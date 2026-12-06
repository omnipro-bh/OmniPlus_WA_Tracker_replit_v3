import type { Express, Response } from "express";
import { and, eq } from "drizzle-orm";
import { db } from "./db";
import { quickReplies } from "@shared/schema";
import { effectiveUserId, requireAuth, requireOwner, type AuthRequest } from "./auth";
import { resolveInboxAccess } from "./plan-access";

/**
 * Quick replies (Stage 3, Agent Productivity).
 *
 * One shared library per tenant: rows are owned by the tenant id
 * (`effectiveUserId`), so an agent reads the owner's shortcuts and the owner
 * manages them. Shortcuts are stored lowercase and without the leading slash —
 * the inbox composer matches `/price` against `shortcut = 'price'`.
 */

const MAX_CONTENT_LENGTH = 4096;
const SHORTCUT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Normalize user input: trim, drop a leading "/", lowercase. */
export function normalizeQuickReplyShortcut(value: unknown): string {
  return String(value ?? "")
    .trim()
    .replace(/^\/+/, "")
    .toLowerCase();
}

export function validateQuickReplyShortcut(shortcut: string): string | null {
  if (!shortcut) return "Shortcut is required";
  if (!SHORTCUT_PATTERN.test(shortcut)) {
    return "Shortcut must be 1-32 characters: letters, numbers, - or _, starting with a letter or number";
  }
  return null;
}

export function validateQuickReplyContent(content: string): string | null {
  if (!content.trim()) return "Content is required";
  if (content.length > MAX_CONTENT_LENGTH) {
    return `Content must be at most ${MAX_CONTENT_LENGTH} characters`;
  }
  return null;
}

function isUniqueViolation(error: any): boolean {
  return error?.code === "23505";
}

/**
 * The plan gate must be real, not cosmetic: a tenant without Inbox cannot read
 * or manage the quick-reply library even by hitting the API directly.
 */
async function ensureInboxAccess(req: AuthRequest, res: Response): Promise<boolean> {
  const allowed = await resolveInboxAccess(effectiveUserId(req));
  if (!allowed) {
    res.status(403).json({ error: "Your plan does not include the Inbox." });
    return false;
  }
  return true;
}

export function registerQuickReplyRoutes(app: Express) {
  // Read is open to agents too — the composer needs the library.
  app.get("/api/quick-replies", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      if (!(await ensureInboxAccess(req, res))) return;

      const userId = effectiveUserId(req);
      const rows = await db
        .select()
        .from(quickReplies)
        .where(eq(quickReplies.userId, userId))
        .orderBy(quickReplies.shortcut);

      res.json({ quickReplies: rows });
    } catch (error: any) {
      console.error("[QuickReplies] List error:", error);
      res.status(500).json({ error: "Failed to load quick replies" });
    }
  });

  app.post(
    "/api/quick-replies",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        if (!(await ensureInboxAccess(req, res))) return;

        const userId = effectiveUserId(req);
        const shortcut = normalizeQuickReplyShortcut(req.body?.shortcut);
        const content = String(req.body?.content ?? "").trim();

        const shortcutError = validateQuickReplyShortcut(shortcut);
        if (shortcutError) return res.status(400).json({ error: shortcutError });
        const contentError = validateQuickReplyContent(content);
        if (contentError) return res.status(400).json({ error: contentError });

        const [created] = await db
          .insert(quickReplies)
          .values({ userId, shortcut, content })
          .returning();

        res.status(201).json(created);
      } catch (error: any) {
        if (isUniqueViolation(error)) {
          return res.status(409).json({ error: "That shortcut already exists" });
        }
        console.error("[QuickReplies] Create error:", error);
        res.status(500).json({ error: "Failed to create quick reply" });
      }
    }
  );

  app.patch(
    "/api/quick-replies/:id",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        if (!(await ensureInboxAccess(req, res))) return;

        const userId = effectiveUserId(req);
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id) || id <= 0) {
          return res.status(400).json({ error: "Invalid quick reply id" });
        }

        const updates: { shortcut?: string; content?: string; updatedAt: Date } = {
          updatedAt: new Date(),
        };

        if (req.body?.shortcut !== undefined) {
          const shortcut = normalizeQuickReplyShortcut(req.body.shortcut);
          const shortcutError = validateQuickReplyShortcut(shortcut);
          if (shortcutError) return res.status(400).json({ error: shortcutError });
          updates.shortcut = shortcut;
        }

        if (req.body?.content !== undefined) {
          const content = String(req.body.content).trim();
          const contentError = validateQuickReplyContent(content);
          if (contentError) return res.status(400).json({ error: contentError });
          updates.content = content;
        }

        if (updates.shortcut === undefined && updates.content === undefined) {
          return res.status(400).json({ error: "Nothing to update" });
        }

        const [updated] = await db
          .update(quickReplies)
          .set(updates)
          .where(and(eq(quickReplies.id, id), eq(quickReplies.userId, userId)))
          .returning();

        if (!updated) return res.status(404).json({ error: "Quick reply not found" });
        res.json(updated);
      } catch (error: any) {
        if (isUniqueViolation(error)) {
          return res.status(409).json({ error: "That shortcut already exists" });
        }
        console.error("[QuickReplies] Update error:", error);
        res.status(500).json({ error: "Failed to update quick reply" });
      }
    }
  );

  app.delete(
    "/api/quick-replies/:id",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        if (!(await ensureInboxAccess(req, res))) return;

        const userId = effectiveUserId(req);
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id) || id <= 0) {
          return res.status(400).json({ error: "Invalid quick reply id" });
        }

        const [deleted] = await db
          .delete(quickReplies)
          .where(and(eq(quickReplies.id, id), eq(quickReplies.userId, userId)))
          .returning({ id: quickReplies.id });

        if (!deleted) return res.status(404).json({ error: "Quick reply not found" });
        res.json({ success: true });
      } catch (error: any) {
        console.error("[QuickReplies] Delete error:", error);
        res.status(500).json({ error: "Failed to delete quick reply" });
      }
    }
  );
}
