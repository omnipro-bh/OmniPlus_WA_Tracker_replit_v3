import type { Express, Response } from "express";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "./db";
import { branches, channels, chatContacts, departments, users } from "@shared/schema";
import { storage } from "./storage";
import { pruneStaleDepartmentChannels } from "./channel-access";
import { resolveOptionalBranch } from "./branches";
import {
  effectiveUserId,
  requireAuth,
  requireOwner,
  type AuthRequest,
} from "./auth";

/**
 * Departments (Stage 2 CRM): the owner's routing buckets for the shared inbox.
 *
 * - Owners create/rename/delete departments (gated by `plans.departmentLimit`).
 * - Agents belong to one department (`users.departmentId`); chats are routed to
 *   a department (`chat_contacts.departmentId`).
 * - Reads are open to any inbox user (agents need the list for the header
 *   dropdown and the sidebar filter); writes are owner-only.
 */

const MAX_NAME_LENGTH = 50;

function publicDepartment(row: {
  id: number;
  name: string;
  branchId?: number | null;
  channelId?: number | null;
  createdAt: Date;
  updatedAt: Date;
}, branchName?: string | null) {
  return {
    id: row.id,
    name: row.name,
    branchId: row.branchId ?? null,
    branchName: branchName ?? null,
    channelId: row.channelId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Resolve the owner's department gating (0 = departments not available). */
async function resolveDepartmentLimit(ownerId: number): Promise<{
  inboxAccess: boolean;
  departmentLimit: number;
}> {
  const subscription = await storage.getActiveSubscriptionForUser(ownerId);
  if (!subscription) return { inboxAccess: false, departmentLimit: 0 };
  const plan = await storage.getPlan(subscription.planId);
  if (!plan) return { inboxAccess: false, departmentLimit: 0 };
  return {
    inboxAccess: !!plan.inboxAccess,
    departmentLimit: Math.max(0, plan.departmentLimit ?? 0),
  };
}

export interface DepartmentChannelRow {
  id: number;
  userId: number;
  label: string;
  status: string;
  authStatus: string;
}

/**
 * Return a clear, user-facing reason when a department cannot be scoped to a
 * channel, or null when it is owned by the tenant and currently assignable.
 * Missing/foreign channels never leak another tenant's label.
 */
export function departmentChannelValidationError(
  ownerId: number,
  channelId: number,
  row: DepartmentChannelRow | null | undefined
): string | null {
  const suffix = "please choose another channel or All channels";
  if (!row || row.userId !== ownerId) {
    return `Channel #${channelId} is no longer available — ${suffix}`;
  }
  if (row.status === "PAUSED") {
    return `Channel "${row.label}" is paused and unavailable — ${suffix}`;
  }
  if (row.status !== "ACTIVE") {
    return `Channel "${row.label}" is ${row.status.toLowerCase()} and unavailable — ${suffix}`;
  }
  if (row.authStatus !== "AUTHORIZED") {
    return `Channel "${row.label}" is not authorized and unavailable — ${suffix}`;
  }
  return null;
}

/** Normalise + validate a department's channel scope (null = all channels). */
async function normalizeDepartmentChannelId(ownerId: number, raw: unknown): Promise<number | null> {
  if (raw === null || raw === undefined || raw === "") return null;
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error("Invalid channel — please choose another channel or All channels");
  }
  const [channel] = await db
    .select({
      id: channels.id,
      userId: channels.userId,
      label: channels.label,
      status: channels.status,
      authStatus: channels.authStatus,
    })
    .from(channels)
    .where(and(eq(channels.id, id), eq(channels.userId, ownerId)))
    .limit(1);
  const error = departmentChannelValidationError(ownerId, id, channel);
  if (error) throw new Error(error);
  return id;
}

export function registerDepartmentRoutes(app: Express) {
  // List the owner's departments. Open to agents (tenant-scoped).
  app.get(
    "/api/departments",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        // Self-heal stale department channel scopes (deleted/paused/unauthorized)
        // before returning data to the Departments tab.
        await pruneStaleDepartmentChannels(ownerId).catch((error: any) => {
          console.warn("[Departments] Stale channel cleanup failed:", error?.message || error);
        });
        const rows = await db
          .select()
          .from(departments)
          .where(eq(departments.userId, ownerId))
          .orderBy(sql`lower(${departments.name})`);

        const { inboxAccess, departmentLimit } = await resolveDepartmentLimit(ownerId);

        // Pending (open) chats per department, one GROUP BY.
        const pendingRows = await db
          .select({
            departmentId: chatContacts.departmentId,
            count: sql<number>`count(*)::int`,
          })
          .from(chatContacts)
          .where(
            and(
              eq(chatContacts.userId, ownerId),
              isNotNull(chatContacts.departmentId),
              sql`COALESCE(${chatContacts.status}, 'open') = 'open'`
            )
          )
          .groupBy(chatContacts.departmentId);
        const pendingByDepartment = new Map<number, number>(
          pendingRows
            .filter((row) => row.departmentId != null)
            .map((row) => [row.departmentId as number, row.count])
        );

        const branchRows = await db
          .select({ id: branches.id, name: branches.name })
          .from(branches)
          .where(eq(branches.userId, ownerId));
        const branchNameById = new Map(branchRows.map((b) => [b.id, b.name]));

        res.json({
          departments: rows.map((row) => ({
            ...publicDepartment(row, branchNameById.get(row.branchId ?? 0)),
            pendingCount: pendingByDepartment.get(row.id) ?? 0,
          })),
          departmentLimit,
          inboxAccess,
        });
      } catch (error: any) {
        console.error("[Departments] List error:", error);
        res.status(500).json({ error: "Failed to load departments" });
      }
    }
  );

  // Create a department, enforcing the owner's plan limit.
  app.post(
    "/api/departments",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const name = String(req.body?.name ?? "").trim();

        if (!name) {
          return res.status(400).json({ error: "Department name is required" });
        }
        if (name.length > MAX_NAME_LENGTH) {
          return res
            .status(400)
            .json({ error: `Department name is too long (max ${MAX_NAME_LENGTH} characters)` });
        }

        const { inboxAccess, departmentLimit } = await resolveDepartmentLimit(ownerId);
        if (!inboxAccess || departmentLimit <= 0) {
          return res.status(403).json({
            error: "Your plan does not include departments. Upgrade to use departments.",
            code: "PLAN_NO_DEPARTMENTS",
          });
        }

        const existing = await db
          .select({ id: departments.id })
          .from(departments)
          .where(eq(departments.userId, ownerId));
        if (existing.length >= departmentLimit) {
          return res.status(403).json({
            error: `Department limit reached (${departmentLimit}). Delete a department first.`,
            code: "DEPARTMENT_LIMIT",
          });
        }

        const [dupe] = await db
          .select({ id: departments.id })
          .from(departments)
          .where(
            and(
              eq(departments.userId, ownerId),
              eq(sql`lower(${departments.name})`, name.toLowerCase())
            )
          )
          .limit(1);
        if (dupe) {
          return res.status(400).json({ error: "A department with this name already exists" });
        }

        let channelId: number | null;
        try {
          channelId = await normalizeDepartmentChannelId(ownerId, req.body?.channelId);
        } catch (error: any) {
          return res.status(400).json({ error: error.message });
        }

        let branch: { id: number; name: string; channelId: number | null } | null = null;
        try {
          branch = await resolveOptionalBranch(ownerId, req.body?.branchId);
        } catch (error: any) {
          return res.status(400).json({ error: error.message });
        }
        if (branch && branch.channelId != null && channelId != null && branch.channelId !== channelId) {
          return res.status(400).json({ error: "This branch is scoped to a different channel" });
        }

        const [created] = await db
          .insert(departments)
          .values({ userId: ownerId, name, channelId, branchId: branch?.id ?? null })
          .returning();
        res.json({
          success: true,
          department: publicDepartment(created, branch?.name ?? null),
        });
      } catch (error: any) {
        console.error("[Departments] Create error:", error);
        res.status(500).json({ error: "Failed to create department" });
      }
    }
  );

  // Rename a department and/or change its channel scope.
  app.patch(
    "/api/departments/:id",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const id = Number(req.params.id);
        if (!Number.isFinite(id) || id <= 0) {
          return res.status(400).json({ error: "Invalid department id" });
        }

        const body = req.body ?? {};
        const hasName = Object.prototype.hasOwnProperty.call(body, "name");
        const hasChannel = Object.prototype.hasOwnProperty.call(body, "channelId");
        const hasBranch = Object.prototype.hasOwnProperty.call(body, "branchId");
        if (!hasName && !hasChannel && !hasBranch) {
          return res.status(400).json({ error: "Nothing to update" });
        }

        const [existing] = await db
          .select()
          .from(departments)
          .where(and(eq(departments.id, id), eq(departments.userId, ownerId)))
          .limit(1);
        if (!existing) {
          return res.status(404).json({ error: "Department not found" });
        }

        const patch: Record<string, unknown> = { updatedAt: new Date() };

        if (hasName) {
          const name = String(body.name ?? "").trim();
          if (!name) {
            return res.status(400).json({ error: "Department name is required" });
          }
          if (name.length > MAX_NAME_LENGTH) {
            return res.status(400).json({
              error: `Department name is too long (max ${MAX_NAME_LENGTH} characters)`,
            });
          }
          const [dupe] = await db
            .select({ id: departments.id })
            .from(departments)
            .where(
              and(
                eq(departments.userId, ownerId),
                eq(sql`lower(${departments.name})`, name.toLowerCase()),
                sql`${departments.id} <> ${id}`
              )
            )
            .limit(1);
          if (dupe) {
            return res.status(400).json({ error: "A department with this name already exists" });
          }
          patch.name = name;
        }

        if (hasChannel) {
          let channelId: number | null;
          try {
            channelId = await normalizeDepartmentChannelId(ownerId, body.channelId);
          } catch (error: any) {
            return res.status(400).json({ error: error.message });
          }
          patch.channelId = channelId;
        }

        let branchName: string | null | undefined;
        if (hasBranch) {
          let branch: { id: number; name: string; channelId: number | null } | null = null;
          try {
            branch = await resolveOptionalBranch(ownerId, body.branchId);
          } catch (error: any) {
            return res.status(400).json({ error: error.message });
          }
          const effectiveChannelId = hasChannel
            ? (patch.channelId as number | null)
            : (existing.channelId ?? null);
          if (
            branch &&
            branch.channelId != null &&
            effectiveChannelId != null &&
            branch.channelId !== effectiveChannelId
          ) {
            return res.status(400).json({ error: "This branch is scoped to a different channel" });
          }
          patch.branchId = branch?.id ?? null;
          branchName = branch?.name ?? null;
        } else if (hasChannel) {
          // Keep branch/channel scopes consistent when the department moves.
          const nextChannelId = patch.channelId as number | null;
          if (existing.branchId != null) {
            const [currentBranch] = await db
              .select({ id: branches.id, name: branches.name, channelId: branches.channelId })
              .from(branches)
              .where(and(eq(branches.id, existing.branchId), eq(branches.userId, ownerId)))
              .limit(1);
            if (
              currentBranch &&
              currentBranch.channelId != null &&
              nextChannelId != null &&
              currentBranch.channelId !== nextChannelId
            ) {
              return res.status(400).json({ error: "This branch is scoped to a different channel" });
            }
          }
        }

        const [updated] = await db
          .update(departments)
          .set(patch)
          .where(eq(departments.id, id))
          .returning();
        if ((updated.branchId ?? null) !== (existing.branchId ?? null)) {
          // Keep the legacy users.branch_id mirror in sync with the department's
          // branch. Reads always derive the branch from the department.
          await db
            .update(users)
            .set({ branchId: updated.branchId ?? null, updatedAt: new Date() })
            .where(and(eq(users.parentUserId, ownerId), eq(users.departmentId, id)));
        }
        if ((updated.branchId ?? null) == null) {
          // Branch scope is no longer available to agents in this department;
          // degrade it to department scope (the department still exists).
          await db
            .update(users)
            .set({ chatScope: "department", updatedAt: new Date() })
            .where(
              and(
                eq(users.parentUserId, ownerId),
                eq(users.departmentId, id),
                eq(users.chatScope, "branch")
              )
            );
        }
        let resolvedBranchName: string | null = branchName ?? null;
        if (!hasBranch && updated.branchId != null) {
          const [branchRow] = await db
            .select({ name: branches.name })
            .from(branches)
            .where(eq(branches.id, updated.branchId))
            .limit(1);
          resolvedBranchName = branchRow?.name ?? null;
        }
        res.json({
          success: true,
          department: publicDepartment(updated, resolvedBranchName),
        });
      } catch (error: any) {
        console.error("[Departments] Update error:", error);
        res.status(500).json({ error: "Failed to update department" });
      }
    }
  );

  // Delete a department: clears agent and chat assignments.
  app.delete(
    "/api/departments/:id",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const id = Number(req.params.id);
        if (!Number.isFinite(id) || id <= 0) {
          return res.status(400).json({ error: "Invalid department id" });
        }

        const [existing] = await db
          .select({ id: departments.id })
          .from(departments)
          .where(and(eq(departments.id, id), eq(departments.userId, ownerId)))
          .limit(1);
        if (!existing) {
          return res.status(404).json({ error: "Department not found" });
        }

        // Clear the department from this owner's agents (users.departmentId is a
        // plain id; chat_contacts.departmentId clears via its FK onDelete set null).
        // Department/branch chat scopes lose their hierarchy and fall back to
        // assigned-only; "all" and already-assigned agents are untouched.
        await db.transaction(async (tx) => {
          await tx
            .update(users)
            .set({ chatScope: "assigned", updatedAt: new Date() })
            .where(
              and(
                eq(users.parentUserId, ownerId),
                eq(users.departmentId, id),
                inArray(users.chatScope, ["department", "branch"])
              )
            );
          await tx
            .update(users)
            .set({ departmentId: null, branchId: null, updatedAt: new Date() })
            .where(and(eq(users.parentUserId, ownerId), eq(users.departmentId, id)));
          await tx.delete(departments).where(eq(departments.id, id));
        });
        res.json({ success: true, deleted: true });
      } catch (error: any) {
        console.error("[Departments] Delete error:", error);
        res.status(500).json({ error: "Failed to delete department" });
      }
    }
  );
}
