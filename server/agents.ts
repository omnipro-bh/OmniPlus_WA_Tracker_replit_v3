import type { Express, Response } from "express";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "./db";
import { branches, channels, chatContacts, departments, users } from "@shared/schema";
import { storage } from "./storage";
import { pruneStaleChannelIdsForAgents } from "./channel-access";
import { resolveOptionalBranch } from "./branches";
import { agentBranchConflictError } from "@shared/routing";
import {
  DEFAULT_CHAT_SCOPE,
  chatScopeValidationError,
  parseChatScope,
  resolveEffectiveChatScope,
  type ChatScope,
} from "@shared/chat-scope";
import {
  effectiveUserId,
  hashPassword,
  requireAuth,
  requireOwner,
  type AuthRequest,
} from "./auth";

/**
 * Team management (sub-users / agents).
 *
 * Owners create agent accounts that operate on the owner's data (tenant model
 * via `effectiveUserId`). Agents are `role = "agent"` with `parentUserId` set to
 * the owner. Deleting an agent soft-disables it (`status = "suspended"`) so the
 * audit trail (messages, assignments) stays intact.
 */

const MIN_PASSWORD_LENGTH = 8;

/** Accept an optional "#rrggbb" badge color; null when absent or invalid. */
function normalizeAgentColor(value: unknown): string | null {
  const color = String(value ?? "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : null;
}

type AgentDepartment = {
  id: number;
  name: string;
  branchId: number | null;
  branchName: string | null;
};

/** Load a department (with its derived branch) for an agent of this tenant. */
async function loadAgentDepartment(
  ownerId: number,
  departmentId: number
): Promise<AgentDepartment | null> {
  const [row] = await db
    .select({
      id: departments.id,
      name: departments.name,
      branchId: branches.id,
      branchName: branches.name,
    })
    .from(departments)
    .leftJoin(
      branches,
      and(eq(branches.id, departments.branchId), eq(branches.userId, ownerId))
    )
    .where(and(eq(departments.id, departmentId), eq(departments.userId, ownerId)))
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    branchId: row.branchId ?? null,
    branchName: row.branchName ?? null,
  };
}

/** Resolve an optional agent department id; throws a user-facing message. */
async function resolveOptionalAgentDepartment(
  ownerId: number,
  raw: unknown
): Promise<AgentDepartment | null> {
  if (raw === null || raw === undefined || raw === "") return null;
  const departmentId = parseInt(String(raw), 10);
  if (!Number.isFinite(departmentId) || departmentId <= 0) {
    throw new Error("Invalid department id");
  }
  const department = await loadAgentDepartment(ownerId, departmentId);
  if (!department) throw new Error("Department not found");
  return department;
}

function publicAgent(
  user: {
    id: number;
    name: string;
    email: string;
    role: string;
    status: string;
    createdAt: Date | null;
    departmentId?: number | null;
    channelIds?: unknown;
    chatScope?: string | null;
  },
  department?: AgentDepartment | null
) {
  const rawChannelIds = Array.isArray(user.channelIds) ? user.channelIds : null;
  const channelIds = rawChannelIds
    ? rawChannelIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : null;
  // "expired" is meaningless for an agent (it inherits the owner's plan and owns
  // no channels): surface it as "active" so the Team page and the Admin panel
  // agree. Suspended/banned are left untouched.
  const status = user.status === "expired" ? "active" : user.status;
  const chatScope = resolveEffectiveChatScope(user.chatScope, {
    departmentId: department?.id ?? null,
    branchId: department?.branchId ?? null,
  });
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    status,
    createdAt: user.createdAt,
    departmentId: user.departmentId ?? null,
    departmentName: department?.name ?? null,
    // Agent branch is derived from the department only; users.branch_id is a
    // legacy column and is intentionally not read here.
    branchId: department?.branchId ?? null,
    branchName: department?.branchName ?? null,
    channelIds,
    chatScope,
  };
}

/** Resolve the owner's plan agent limit (0 = team not available). */
async function resolveAgentLimit(ownerId: number): Promise<{
  inboxAccess: boolean;
  agentLimit: number;
}> {
  const subscription = await storage.getActiveSubscriptionForUser(ownerId);
  if (!subscription) return { inboxAccess: false, agentLimit: 0 };
  const plan = await storage.getPlan(subscription.planId);
  if (!plan) return { inboxAccess: false, agentLimit: 0 };
  return {
    inboxAccess: !!plan.inboxAccess,
    agentLimit: Math.max(0, plan.agentLimit ?? 0),
  };
}

/**
 * Parse the raw `channelIds` array into unique positive integers.
 * Accepts numbers and numeric strings (older JSON rows may contain strings)
 * and rejects malformed values instead of silently turning them into "all
 * channels".
 */
export function parseChannelIdList(raw: unknown[]): number[] {
  const ids: number[] = [];
  for (const value of raw) {
    const parsed =
      typeof value === "number"
        ? value
        : typeof value === "string" && /^\d+$/.test(value.trim())
          ? Number(value.trim())
          : NaN;
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error("Invalid channel id in channelIds");
    }
    if (!ids.includes(parsed)) ids.push(parsed);
  }
  return ids;
}

interface AssignableChannelRow {
  id: number;
  userId: number;
  label: string;
  status: string;
  authStatus: string;
}

/**
 * Return a specific, user-facing reason when any requested channel cannot be
 * assigned to an agent, or null when every channel is owned by the tenant and
 * is ACTIVE + AUTHORIZED. Non-owned channels deliberately produce the same
 * "not available" message as deleted ones so other tenants' labels never leak.
 */
export function channelAccessValidationError(
  ownerId: number,
  requestedIds: number[],
  rows: AssignableChannelRow[]
): string | null {
  const owned = new Map(
    rows.filter((row) => row.userId === ownerId).map((row) => [row.id, row])
  );
  const errors: string[] = [];
  for (const id of requestedIds) {
    const row = owned.get(id);
    if (!row) {
      errors.push(`Channel #${id} is no longer available and cannot be assigned.`);
      continue;
    }
    if (row.status === "PAUSED") {
      errors.push(`Channel "${row.label}" is paused and cannot be assigned.`);
      continue;
    }
    if (row.status !== "ACTIVE") {
      errors.push(
        `Channel "${row.label}" is ${row.status.toLowerCase()} and cannot be assigned.`
      );
      continue;
    }
    if (row.authStatus !== "AUTHORIZED") {
      errors.push(`Channel "${row.label}" is not authorized and cannot be assigned.`);
    }
  }
  return errors.length > 0 ? errors.join(" ") : null;
}

/**
 * Normalise + validate the `channelIds` the owner wants to grant an agent.
 * `null` / missing / empty → null (all channels). Each id must be a channel
 * owned by this tenant that is ACTIVE and AUTHORIZED.
 */
async function normalizeChannelIds(ownerId: number, raw: unknown): Promise<number[] | null> {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) throw new Error("channelIds must be an array");
  const ids = parseChannelIdList(raw);
  if (ids.length === 0) return null; // empty = all channels
  const rows = await db
    .select({
      id: channels.id,
      userId: channels.userId,
      label: channels.label,
      status: channels.status,
      authStatus: channels.authStatus,
    })
    .from(channels)
    .where(and(eq(channels.userId, ownerId), inArray(channels.id, ids)));
  const error = channelAccessValidationError(ownerId, ids, rows);
  if (error) throw new Error(error);
  return ids;
}

export function registerAgentRoutes(app: Express) {
  // List the owner's agents (includes suspended ones for auditing).
  app.get(
    "/api/agents",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        // Self-heal existing stale channel ids (deleted/paused/unauthorized)
        // before returning agents to the Team page.
        await pruneStaleChannelIdsForAgents(ownerId).catch((error: any) => {
          console.warn("[Agents] Stale channel cleanup failed:", error?.message || error);
        });
        const rows = await db
          .select()
          .from(users)
          .where(eq(users.parentUserId, ownerId))
          .orderBy(users.createdAt);

        const { inboxAccess, agentLimit } = await resolveAgentLimit(ownerId);

        // Resolve each agent's department and its branch in one query.
        const departmentRows = await db
          .select({
            id: departments.id,
            name: departments.name,
            branchId: branches.id,
            branchName: branches.name,
          })
          .from(departments)
          .leftJoin(
            branches,
            and(eq(branches.id, departments.branchId), eq(branches.userId, ownerId))
          )
          .where(eq(departments.userId, ownerId));
        const departmentById = new Map<number, AgentDepartment>(
          departmentRows.map((d) => [
            d.id,
            {
              id: d.id,
              name: d.name,
              branchId: d.branchId ?? null,
              branchName: d.branchName ?? null,
            },
          ])
        );

        res.json({
          agents: rows.map((row) =>
            publicAgent(
              row,
              row.departmentId != null ? (departmentById.get(row.departmentId) ?? null) : null
            )
          ),
          agentLimit,
          inboxAccess,
          activeCount: rows.filter((row) => row.status === "active" || row.status === "expired").length,
        });
      } catch (error: any) {
        console.error("[Agents] List error:", error);
        res.status(500).json({ error: "Failed to load agents" });
      }
    }
  );

  // Create an agent, enforcing the owner's plan agent limit.
  app.post(
    "/api/agents",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const name = String(req.body?.name ?? "").trim();
        const email = String(req.body?.email ?? "").trim().toLowerCase();
        const password = String(req.body?.password ?? "");

        if (!name || !email || !password) {
          return res
            .status(400)
            .json({ error: "Name, email and password are required" });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return res.status(400).json({ error: "Enter a valid email address" });
        }
        if (password.length < MIN_PASSWORD_LENGTH) {
          return res
            .status(400)
            .json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` });
        }

        const { inboxAccess, agentLimit } = await resolveAgentLimit(ownerId);
        if (!inboxAccess || agentLimit <= 0) {
          return res.status(403).json({
            error: "Your plan does not include team members. Upgrade to add agents.",
            code: "PLAN_NO_AGENTS",
          });
        }

        // Count active agents against the limit (suspended seats are freed; an
        // agent can also be stuck "expired", which we treat as active since it
        // inherits the owner's plan).
        const [{ count }] = await db
          .select({ count: sql<number>`COUNT(*)::int` })
          .from(users)
          .where(
            and(
              eq(users.parentUserId, ownerId),
              inArray(users.status, ["active", "expired"])
            )
          );
        if (Number(count) >= agentLimit) {
          return res.status(403).json({
            error: `Agent limit reached (${agentLimit}). Upgrade your plan to add more.`,
            code: "AGENT_LIMIT_REACHED",
          });
        }

        const existing = await storage.getUserByEmail(email);
        if (existing) {
          return res.status(409).json({ error: "Email already registered" });
        }

        let channelIds: number[] | null;
        try {
          channelIds = await normalizeChannelIds(ownerId, req.body?.channelIds);
        } catch (error: any) {
          console.warn("[Agents] Create channel access rejected:", {
            ownerId,
            channelIds: req.body?.channelIds,
            error: error?.message,
          });
          return res.status(400).json({ error: error.message });
        }

        const color = normalizeAgentColor(req.body?.color);

        let department: AgentDepartment | null = null;
        try {
          department = await resolveOptionalAgentDepartment(ownerId, req.body?.departmentId);
        } catch (error: any) {
          return res.status(400).json({ error: error.message });
        }

        // Branch is derived from the department; reject any independent branch
        // request that would conflict with it.
        const body = req.body ?? {};
        if (Object.prototype.hasOwnProperty.call(body, "branchId")) {
          let requestedBranch: { id: number; name: string; channelId: number | null } | null = null;
          try {
            requestedBranch = await resolveOptionalBranch(ownerId, body.branchId);
          } catch (error: any) {
            return res.status(400).json({ error: error.message });
          }
          const conflict = agentBranchConflictError(
            requestedBranch?.id ?? null,
            department?.branchId ?? null
          );
          if (conflict) return res.status(400).json({ error: conflict });
        }

        let chatScope: ChatScope = DEFAULT_CHAT_SCOPE;
        if (
          body.chatScope !== undefined &&
          body.chatScope !== null &&
          body.chatScope !== ""
        ) {
          const parsedScope = parseChatScope(body.chatScope);
          if (!parsedScope) {
            return res.status(400).json({ error: "Invalid chat visibility scope" });
          }
          const scopeContext = {
            departmentId: department?.id ?? null,
            branchId: department?.branchId ?? null,
          };
          const scopeError = chatScopeValidationError(parsedScope, scopeContext);
          if (scopeError) return res.status(400).json({ error: scopeError });
          chatScope = parsedScope;
        }

        const passwordHash = await hashPassword(password);
        const [agent] = await db
          .insert(users)
          .values({
            name,
            email,
            passwordHash,
            role: "agent",
            parentUserId: ownerId,
            status: "active",
            departmentId: department?.id ?? null,
            // Stored mirror of the department branch for backwards compatibility;
            // all reads derive the branch from departments.branch_id.
            branchId: department?.branchId ?? null,
            channelIds,
            chatScope,
            color,
          })
          .returning();

        res.status(201).json({
          success: true,
          agent: publicAgent(agent, department),
        });
      } catch (error: any) {
        console.error("[Agents] Create error:", error);
        res.status(500).json({ error: "Failed to create agent" });
      }
    }
  );

  // Soft-disable an agent: keeps the row (and its audit history) but blocks login.
  app.delete(
    "/api/agents/:id",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const agentId = parseInt(String(req.params.id ?? ""), 10);
        if (!Number.isFinite(agentId) || agentId <= 0) {
          return res.status(400).json({ error: "Invalid agent id" });
        }

        const [agent] = await db
          .select()
          .from(users)
          .where(and(eq(users.id, agentId), eq(users.parentUserId, ownerId)));

        if (!agent) {
          return res.status(404).json({ error: "Agent not found" });
        }

        // Bump sessionVersion so an active session is invalidated immediately.
        await db
          .update(users)
          .set({
            status: "suspended",
            sessionVersion: sql`${users.sessionVersion} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(users.id, agentId));

        res.json({ success: true });
      } catch (error: any) {
        console.error("[Agents] Delete error:", error);
        res.status(500).json({ error: "Failed to remove agent" });
      }
    }
  );

  // Re-activate a previously suspended agent (within the plan limit).
  app.post(
    "/api/agents/:id/reactivate",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const agentId = parseInt(String(req.params.id ?? ""), 10);
        if (!Number.isFinite(agentId) || agentId <= 0) {
          return res.status(400).json({ error: "Invalid agent id" });
        }

        const [agent] = await db
          .select()
          .from(users)
          .where(and(eq(users.id, agentId), eq(users.parentUserId, ownerId)));
        if (!agent) {
          return res.status(404).json({ error: "Agent not found" });
        }

        const { inboxAccess, agentLimit } = await resolveAgentLimit(ownerId);
        if (!inboxAccess || agentLimit <= 0) {
          return res.status(403).json({
            error: "Your plan does not include team members. Upgrade to add agents.",
            code: "PLAN_NO_AGENTS",
          });
        }

        const [{ count }] = await db
          .select({ count: sql<number>`COUNT(*)::int` })
          .from(users)
          .where(and(eq(users.parentUserId, ownerId), inArray(users.status, ["active", "expired"])));
        if (Number(count) >= agentLimit) {
          return res.status(403).json({
            error: `Agent limit reached (${agentLimit}).`,
            code: "AGENT_LIMIT_REACHED",
          });
        }

        await db
          .update(users)
          .set({ status: "active", updatedAt: new Date() })
          .where(eq(users.id, agentId));

        res.json({ success: true });
      } catch (error: any) {
        console.error("[Agents] Reactivate error:", error);
        res.status(500).json({ error: "Failed to reactivate agent" });
      }
    }
  );

  // Reset an agent's password (owner only). Rehashes and bumps sessionVersion so
  // the agent is signed out and must log in with the new password.
  app.post(
    "/api/agents/:id/reset-password",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const agentId = parseInt(String(req.params.id ?? ""), 10);
        if (!Number.isFinite(agentId) || agentId <= 0) {
          return res.status(400).json({ error: "Invalid agent id" });
        }

        const password = String(req.body?.password ?? "");
        if (password.length < MIN_PASSWORD_LENGTH) {
          return res
            .status(400)
            .json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` });
        }

        const [agent] = await db
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.id, agentId), eq(users.parentUserId, ownerId)))
          .limit(1);
        if (!agent) {
          return res.status(404).json({ error: "Agent not found" });
        }

        const passwordHash = await hashPassword(password);
        await db
          .update(users)
          .set({
            passwordHash,
            sessionVersion: sql`${users.sessionVersion} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(users.id, agentId));

        res.json({ success: true });
      } catch (error: any) {
        console.error("[Agents] Reset password error:", error);
        res.status(500).json({ error: "Failed to reset agent password" });
      }
    }
  );

  // Permanently delete an agent (owner only). Unlike `DELETE /api/agents/:id`
  // (soft-disable), this removes the row, freeing a seat and unassigning their
  // chats via the `assigned_to` SET NULL foreign key — chat history stays intact.
  app.delete(
    "/api/agents/:id/permanent",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const agentId = parseInt(String(req.params.id ?? ""), 10);
        if (!Number.isFinite(agentId) || agentId <= 0) {
          return res.status(400).json({ error: "Invalid agent id" });
        }

        const [agent] = await db
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.id, agentId), eq(users.parentUserId, ownerId)))
          .limit(1);
        if (!agent) {
          return res.status(404).json({ error: "Agent not found" });
        }

        // Unassign their chats explicitly (the FK is SET NULL too; this keeps the
        // intent obvious and leaves nothing pointing at the soon-deleted row).
        await db
          .update(chatContacts)
          .set({ assignedTo: null, lastAssignedTo: null })
          .where(eq(chatContacts.assignedTo, agentId));
        await db
          .update(chatContacts)
          .set({ lastAssignedTo: null })
          .where(eq(chatContacts.lastAssignedTo, agentId));

        await db.delete(users).where(eq(users.id, agentId));

        res.json({ success: true });
      } catch (error: any) {
        console.error("[Agents] Permanent delete error:", error);
        res.status(500).json({ error: "Failed to delete agent" });
      }
    }
  );

  // Update an agent's department and/or channel access (partial).
  app.patch(
    "/api/agents/:id",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const agentId = parseInt(String(req.params.id ?? ""), 10);
        if (!Number.isFinite(agentId) || agentId <= 0) {
          return res.status(400).json({ error: "Invalid agent id" });
        }

        const [agent] = await db
          .select({
            id: users.id,
            departmentId: users.departmentId,
            chatScope: users.chatScope,
          })
          .from(users)
          .where(and(eq(users.id, agentId), eq(users.parentUserId, ownerId)))
          .limit(1);
        if (!agent) {
          return res.status(404).json({ error: "Agent not found" });
        }

        const body = req.body ?? {};
        const hasDepartment = Object.prototype.hasOwnProperty.call(body, "departmentId");
        const hasBranch = Object.prototype.hasOwnProperty.call(body, "branchId");
        const hasChannels = Object.prototype.hasOwnProperty.call(body, "channelIds");
        const hasColor = Object.prototype.hasOwnProperty.call(body, "color");
        const hasChatScope = Object.prototype.hasOwnProperty.call(body, "chatScope");
        if (!hasDepartment && !hasBranch && !hasChannels && !hasColor && !hasChatScope) {
          return res.status(400).json({ error: "Nothing to update" });
        }

        const patch: Record<string, unknown> = { updatedAt: new Date() };

        let nextDepartmentId: number | null = agent.departmentId ?? null;
        let department: AgentDepartment | null = null;
        if (hasDepartment) {
          try {
            department = await resolveOptionalAgentDepartment(ownerId, body.departmentId);
          } catch (error: any) {
            return res.status(400).json({ error: error.message });
          }
          nextDepartmentId = department?.id ?? null;
          patch.departmentId = nextDepartmentId;
        } else if (nextDepartmentId != null) {
          department = await loadAgentDepartment(ownerId, nextDepartmentId);
        }

        if (hasBranch) {
          let requestedBranch: { id: number; name: string; channelId: number | null } | null = null;
          try {
            requestedBranch = await resolveOptionalBranch(ownerId, body.branchId);
          } catch (error: any) {
            return res.status(400).json({ error: error.message });
          }
          const conflict = agentBranchConflictError(
            requestedBranch?.id ?? null,
            department?.branchId ?? null
          );
          if (conflict) return res.status(400).json({ error: conflict });
        }

        if (hasDepartment || hasBranch) {
          // Always mirror the department's branch; agents never own an
          // independent branch.
          patch.branchId = department?.branchId ?? null;
        }

        if (hasChannels) {
          let channelIds: number[] | null;
          try {
            channelIds = await normalizeChannelIds(ownerId, body.channelIds);
          } catch (error: any) {
            console.warn("[Agents] Update channel access rejected:", {
              ownerId,
              agentId,
              channelIds: body.channelIds,
              error: error?.message,
            });
            return res.status(400).json({ error: error.message });
          }
          patch.channelIds = channelIds;
        }

        if (hasColor) {
          patch.color = normalizeAgentColor(body.color);
        }

        const scopeContext = {
          departmentId: department?.id ?? null,
          branchId: department?.branchId ?? null,
        };
        let finalChatScope: ChatScope;
        if (hasChatScope) {
          const parsedScope = parseChatScope(body.chatScope);
          if (!parsedScope) {
            return res.status(400).json({ error: "Invalid chat visibility scope" });
          }
          const scopeError = chatScopeValidationError(parsedScope, scopeContext);
          if (scopeError) return res.status(400).json({ error: scopeError });
          finalChatScope = parsedScope;
          patch.chatScope = parsedScope;
        } else {
          // Keep persisted scope valid after a department/branch change (or a
          // pre-existing stale value): branch -> department -> assigned.
          finalChatScope = resolveEffectiveChatScope(agent.chatScope, scopeContext);
          if (finalChatScope !== agent.chatScope) {
            patch.chatScope = finalChatScope;
          }
        }

        await db.update(users).set(patch).where(eq(users.id, agentId));

        res.json({
          success: true,
          ...patch,
          departmentId: nextDepartmentId,
          departmentName: department?.name ?? null,
          branchId: department?.branchId ?? null,
          branchName: department?.branchName ?? null,
          chatScope: finalChatScope,
        });
      } catch (error: any) {
        console.error("[Agents] Update error:", error);
        res.status(500).json({ error: "Failed to update agent" });
      }
    }
  );
}
