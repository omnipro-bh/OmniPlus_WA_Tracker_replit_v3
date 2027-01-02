import type { Express, Response } from "express";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "./db";
import { branches, channels, chatContacts, departments, users } from "@shared/schema";
import { storage } from "./storage";
import { pruneStaleBranchChannels } from "./channel-access";
import {
  effectiveUserId,
  requireAuth,
  requireOwner,
  type AuthRequest,
} from "./auth";

/**
 * Branches (optional routing layer above departments) for the shared inbox.
 *
 * - Owners create/rename/delete branches (gated by `plans.branchLimit`, 0 = disabled).
 * - A branch is optionally scoped to one channel (`channelId = null` = all channels).
 * - Departments, agents and chats may reference one branch.
 * - Reads are open to any inbox user; writes are owner-only.
 */

const MAX_NAME_LENGTH = 50;

function publicBranch(row: {
  id: number;
  name: string;
  channelId?: number | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: row.id,
    name: row.name,
    channelId: row.channelId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Resolve the owner's branch gating (0 = branches not available). */
async function resolveBranchLimit(ownerId: number): Promise<{
  inboxAccess: boolean;
  branchLimit: number;
}> {
  const subscription = await storage.getActiveSubscriptionForUser(ownerId);
  if (!subscription) return { inboxAccess: false, branchLimit: 0 };
  const plan = await storage.getPlan(subscription.planId);
  if (!plan) return { inboxAccess: false, branchLimit: 0 };
  return {
    inboxAccess: !!plan.inboxAccess,
    branchLimit: Math.max(0, plan.branchLimit ?? 0),
  };
}

export interface BranchChannelRow {
  id: number;
  userId: number;
  label: string;
  status: string;
  authStatus: string;
}

/** User-facing reason a branch cannot be scoped to a channel, or null if valid. */
export function branchChannelValidationError(
  ownerId: number,
  channelId: number,
  row: BranchChannelRow | null | undefined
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

/** Resolve an optional branch id for an owner. Throws a user-facing error. */
export async function resolveOptionalBranch(
  ownerId: number,
  raw: unknown
): Promise<{ id: number; name: string; channelId: number | null } | null> {
  if (raw === null || raw === undefined || raw === "") return null;
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new Error("Invalid branch id");
  const [branch] = await db
    .select({ id: branches.id, name: branches.name, channelId: branches.channelId })
    .from(branches)
    .where(and(eq(branches.id, id), eq(branches.userId, ownerId)))
    .limit(1);
  if (!branch) throw new Error("Branch not found");
  return branch;
}

/** Normalise + validate a branch's channel scope (null = all channels). */
async function normalizeBranchChannelId(ownerId: number, raw: unknown): Promise<number | null> {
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
  const error = branchChannelValidationError(ownerId, id, channel);
  if (error) throw new Error(error);
  return id;
}

export function registerBranchRoutes(app: Express) {
  // List the owner's branches. Open to agents (tenant-scoped).
  app.get(
    "/api/branches",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        await pruneStaleBranchChannels(ownerId).catch((error: any) => {
          console.warn("[Branches] Stale channel cleanup failed:", error?.message || error);
        });
        const rows = await db
          .select()
          .from(branches)
          .where(eq(branches.userId, ownerId))
          .orderBy(sql`lower(${branches.name})`);

        const { inboxAccess, branchLimit } = await resolveBranchLimit(ownerId);

        const pendingRows = await db
          .select({
            branchId: chatContacts.branchId,
            count: sql<number>`count(*)::int`,
          })
          .from(chatContacts)
          .where(
            and(
              eq(chatContacts.userId, ownerId),
              isNotNull(chatContacts.branchId),
              sql`COALESCE(${chatContacts.status}, 'open') = 'open'`
            )
          )
          .groupBy(chatContacts.branchId);
        const pendingByBranch = new Map<number, number>(
          pendingRows
            .filter((row) => row.branchId != null)
            .map((row) => [row.branchId as number, row.count])
        );

        res.json({
          branches: rows.map((row) => ({
            ...publicBranch(row),
            pendingCount: pendingByBranch.get(row.id) ?? 0,
          })),
          branchLimit,
          inboxAccess,
        });
      } catch (error: any) {
        console.error("[Branches] List error:", error);
        res.status(500).json({ error: "Failed to load branches" });
      }
    }
  );

  // Create a branch, enforcing the owner's plan limit.
  app.post(
    "/api/branches",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const name = String(req.body?.name ?? "").trim();

        if (!name) {
          return res.status(400).json({ error: "Branch name is required" });
        }
        if (name.length > MAX_NAME_LENGTH) {
          return res
            .status(400)
            .json({ error: `Branch name is too long (max ${MAX_NAME_LENGTH} characters)` });
        }

        const { inboxAccess, branchLimit } = await resolveBranchLimit(ownerId);
        if (!inboxAccess || branchLimit <= 0) {
          return res.status(403).json({
            error: "Your plan does not include branches. Upgrade to use branches.",
            code: "PLAN_NO_BRANCHES",
          });
        }

        const existing = await db
          .select({ id: branches.id })
          .from(branches)
          .where(eq(branches.userId, ownerId));
        if (existing.length >= branchLimit) {
          return res.status(403).json({
            error: `Branch limit reached (${branchLimit}). Delete a branch first.`,
            code: "BRANCH_LIMIT",
          });
        }

        const [dupe] = await db
          .select({ id: branches.id })
          .from(branches)
          .where(
            and(
              eq(branches.userId, ownerId),
              eq(sql`lower(${branches.name})`, name.toLowerCase())
            )
          )
          .limit(1);
        if (dupe) {
          return res.status(400).json({ error: "A branch with this name already exists" });
        }

        let channelId: number | null;
        try {
          channelId = await normalizeBranchChannelId(ownerId, req.body?.channelId);
        } catch (error: any) {
          return res.status(400).json({ error: error.message });
        }

        const [created] = await db
          .insert(branches)
          .values({ userId: ownerId, name, channelId })
          .returning();
        res.json({ success: true, branch: publicBranch(created) });
      } catch (error: any) {
        console.error("[Branches] Create error:", error);
        res.status(500).json({ error: "Failed to create branch" });
      }
    }
  );

  // Rename a branch and/or change its channel scope.
  app.patch(
    "/api/branches/:id",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const id = Number(req.params.id);
        if (!Number.isFinite(id) || id <= 0) {
          return res.status(400).json({ error: "Invalid branch id" });
        }

        const body = req.body ?? {};
        const hasName = Object.prototype.hasOwnProperty.call(body, "name");
        const hasChannel = Object.prototype.hasOwnProperty.call(body, "channelId");
        if (!hasName && !hasChannel) {
          return res.status(400).json({ error: "Nothing to update" });
        }

        const [existing] = await db
          .select()
          .from(branches)
          .where(and(eq(branches.id, id), eq(branches.userId, ownerId)))
          .limit(1);
        if (!existing) {
          return res.status(404).json({ error: "Branch not found" });
        }

        const patch: Record<string, unknown> = { updatedAt: new Date() };

        if (hasName) {
          const name = String(body.name ?? "").trim();
          if (!name) {
            return res.status(400).json({ error: "Branch name is required" });
          }
          if (name.length > MAX_NAME_LENGTH) {
            return res.status(400).json({
              error: `Branch name is too long (max ${MAX_NAME_LENGTH} characters)`,
            });
          }
          const [dupe] = await db
            .select({ id: branches.id })
            .from(branches)
            .where(
              and(
                eq(branches.userId, ownerId),
                eq(sql`lower(${branches.name})`, name.toLowerCase()),
                sql`${branches.id} <> ${id}`
              )
            )
            .limit(1);
          if (dupe) {
            return res.status(400).json({ error: "A branch with this name already exists" });
          }
          patch.name = name;
        }

        if (hasChannel) {
          let channelId: number | null;
          try {
            channelId = await normalizeBranchChannelId(ownerId, body.channelId);
          } catch (error: any) {
            return res.status(400).json({ error: error.message });
          }
          patch.channelId = channelId;
        }

        const [updated] = await db
          .update(branches)
          .set(patch)
          .where(eq(branches.id, id))
          .returning();
        res.json({ success: true, branch: publicBranch(updated) });
      } catch (error: any) {
        console.error("[Branches] Update error:", error);
        res.status(500).json({ error: "Failed to update branch" });
      }
    }
  );

  // Delete a branch: departments, agents and chats clear via ON DELETE SET NULL.
  app.delete(
    "/api/branches/:id",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const id = Number(req.params.id);
        if (!Number.isFinite(id) || id <= 0) {
          return res.status(400).json({ error: "Invalid branch id" });
        }

        const [existing] = await db
          .select({ id: branches.id })
          .from(branches)
          .where(and(eq(branches.id, id), eq(branches.userId, ownerId)))
          .limit(1);
        if (!existing) {
          return res.status(404).json({ error: "Branch not found" });
        }

        // Agents whose derived branch disappears lose branch scope. Those with
        // a department fall back to department scope; the rest to assigned-only.
        const affectedDepartments = await db
          .select({ id: departments.id })
          .from(departments)
          .where(and(eq(departments.userId, ownerId), eq(departments.branchId, id)));
        const affectedDepartmentIds = affectedDepartments.map((row) => row.id);

        await db.transaction(async (tx) => {
          if (affectedDepartmentIds.length > 0) {
            await tx
              .update(users)
              .set({ chatScope: "department", updatedAt: new Date() })
              .where(
                and(
                  eq(users.parentUserId, ownerId),
                  eq(users.chatScope, "branch"),
                  inArray(users.departmentId, affectedDepartmentIds)
                )
              );
          }
          await tx
            .update(users)
            .set({ chatScope: "assigned", updatedAt: new Date() })
            .where(
              and(
                eq(users.parentUserId, ownerId),
                eq(users.chatScope, "branch"),
                isNull(users.departmentId)
              )
            );
          await tx.delete(branches).where(eq(branches.id, id));
        });
        res.json({ success: true, deleted: true });
      } catch (error: any) {
        console.error("[Branches] Delete error:", error);
        res.status(500).json({ error: "Failed to delete branch" });
      }
    }
  );
}
