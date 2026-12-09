import type { Express, Response } from "express";
import { and, eq, sql } from "drizzle-orm";
import { db } from "./db";
import { departments, users } from "@shared/schema";
import { storage } from "./storage";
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

function publicAgent(
  user: {
    id: number;
    name: string;
    email: string;
    role: string;
    status: string;
    createdAt: Date | null;
    departmentId?: number | null;
  },
  departmentName?: string | null
) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
    departmentId: user.departmentId ?? null,
    departmentName: departmentName ?? null,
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

export function registerAgentRoutes(app: Express) {
  // List the owner's agents (includes suspended ones for auditing).
  app.get(
    "/api/agents",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const ownerId = effectiveUserId(req);
        const rows = await db
          .select()
          .from(users)
          .where(eq(users.parentUserId, ownerId))
          .orderBy(users.createdAt);

        const { inboxAccess, agentLimit } = await resolveAgentLimit(ownerId);

        // Resolve each agent's department name in one query.
        const departmentRows = await db
          .select({ id: departments.id, name: departments.name })
          .from(departments)
          .where(eq(departments.userId, ownerId));
        const nameById = new Map(departmentRows.map((d) => [d.id, d.name]));

        res.json({
          agents: rows.map((row) => publicAgent(row, nameById.get(row.departmentId ?? 0))),
          agentLimit,
          inboxAccess,
          activeCount: rows.filter((row) => row.status === "active").length,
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

        // Count active agents against the limit (suspended seats are freed).
        const [{ count }] = await db
          .select({ count: sql<number>`COUNT(*)::int` })
          .from(users)
          .where(
            and(
              eq(users.parentUserId, ownerId),
              eq(users.status, "active")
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
          })
          .returning();

        res.status(201).json({ success: true, agent: publicAgent(agent) });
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
          .where(and(eq(users.parentUserId, ownerId), eq(users.status, "active")));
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

  // Update an agent's department (Stage 2 CRM). `departmentId: null` unassigns.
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
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.id, agentId), eq(users.parentUserId, ownerId)))
          .limit(1);
        if (!agent) {
          return res.status(404).json({ error: "Agent not found" });
        }

        if (!("departmentId" in (req.body ?? {}))) {
          return res.status(400).json({ error: "departmentId is required" });
        }

        const rawDepartment = req.body?.departmentId;
        let departmentId: number | null = null;
        if (rawDepartment !== null && rawDepartment !== undefined && rawDepartment !== "") {
          departmentId = parseInt(String(rawDepartment), 10);
          if (!Number.isFinite(departmentId) || departmentId <= 0) {
            return res.status(400).json({ error: "Invalid department id" });
          }
          const [department] = await db
            .select({ id: departments.id })
            .from(departments)
            .where(and(eq(departments.id, departmentId), eq(departments.userId, ownerId)))
            .limit(1);
          if (!department) {
            return res.status(400).json({ error: "Department not found" });
          }
        }

        await db
          .update(users)
          .set({ departmentId, updatedAt: new Date() })
          .where(eq(users.id, agentId));

        res.json({ success: true, departmentId });
      } catch (error: any) {
        console.error("[Agents] Update error:", error);
        res.status(500).json({ error: "Failed to update agent" });
      }
    }
  );
}
