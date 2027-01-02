import type { Express, Response } from "express";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { db } from "./db";
import { chatContacts, chatLabels, labels } from "@shared/schema";
import { effectiveUserId, identityUserId, requireAuth, requireOwner, type AuthRequest } from "./auth";
import { storage } from "./storage";
import { normalizeInboxPhone } from "./inbox-helpers";
import {
  chatMatchesScope,
  chatScopeForbiddenMessage,
  loadChatScopeAccess,
  loadChatScopeSubject,
} from "./chat-scope";

/**
 * CRM labels (Stage 3, Agent Productivity).
 *
 * These are local-only: they are NOT mirrored to WhatsApp, so they cost no
 * WHAPI quota and never touch the workflow "Chatbot"/"Inquiries" labeling.
 * A label is applied to a conversation, i.e. one `chat_contacts` row
 * (channel + phone), via `chat_labels`.
 */

const MAX_LABELS_PER_CHAT = 50;
const NAME_MAX_LENGTH = 50;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_COLOR = "#6366f1";

export function normalizeLabelName(value: unknown): string {
  return String(value ?? "").trim();
}

export function validateLabelName(name: string): string | null {
  if (!name) return "Label name is required";
  if (name.length > NAME_MAX_LENGTH) {
    return `Label name must be at most ${NAME_MAX_LENGTH} characters`;
  }
  return null;
}

/** Accepts "#rrggbb" (case-insensitive); anything else falls back to the default. */
export function normalizeLabelColor(value: unknown): string {
  const color = String(value ?? "").trim();
  return COLOR_PATTERN.test(color) ? color.toLowerCase() : DEFAULT_COLOR;
}

function isUniqueViolation(error: any): boolean {
  return error?.code === "23505";
}

function parseId(value: unknown): number | null {
  const id = parseInt(String(value ?? ""), 10);
  return Number.isFinite(id) && id > 0 ? id : null;
}

/** Resolve the conversation row, creating it for a chat we only know from messages. */
async function resolveChatContactId(
  userId: number,
  channelId: number,
  phone: string
): Promise<number> {
  const now = new Date();
  const [contact] = await db
    .insert(chatContacts)
    .values({
      userId,
      channelId,
      provider: "whapi",
      contactPhone: phone,
      contactName: null,
      lastSyncedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [chatContacts.channelId, chatContacts.contactPhone],
      set: { updatedAt: now },
    })
    .returning({ id: chatContacts.id });

  return contact.id;
}

export function registerLabelRoutes(app: Express) {
  // Catalog with usage counts (shown in the manager/dropdown).
  app.get("/api/labels", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const rows = await db
        .select({
          id: labels.id,
          name: labels.name,
          color: labels.color,
          createdAt: labels.createdAt,
          updatedAt: labels.updatedAt,
          chatCount: sql<number>`count(${chatLabels.id})::int`,
        })
        .from(labels)
        .leftJoin(chatLabels, eq(chatLabels.labelId, labels.id))
        .where(eq(labels.userId, userId))
        .groupBy(labels.id)
        .orderBy(labels.name);

      res.json({ labels: rows });
    } catch (error: any) {
      console.error("[Labels] List error:", error);
      res.status(500).json({ error: "Failed to load labels" });
    }
  });

  // Creation is inline in the chat header, so agents may create labels too.
  app.post("/api/labels", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const name = normalizeLabelName(req.body?.name);
      const nameError = validateLabelName(name);
      if (nameError) return res.status(400).json({ error: nameError });
      const color = normalizeLabelColor(req.body?.color);

      const [created] = await db
        .insert(labels)
        .values({ userId, name, color })
        .returning();

      res.status(201).json({ ...created, chatCount: 0 });
    } catch (error: any) {
      if (isUniqueViolation(error)) {
        return res.status(409).json({ error: "A label with that name already exists" });
      }
      console.error("[Labels] Create error:", error);
      res.status(500).json({ error: "Failed to create label" });
    }
  });

  app.patch("/api/labels/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const id = parseId(req.params.id);
      if (!id) return res.status(400).json({ error: "Invalid label id" });

      const updates: { name?: string; color?: string; updatedAt: Date } = {
        updatedAt: new Date(),
      };

      if (req.body?.name !== undefined) {
        const name = normalizeLabelName(req.body.name);
        const nameError = validateLabelName(name);
        if (nameError) return res.status(400).json({ error: nameError });
        updates.name = name;
      }
      if (req.body?.color !== undefined) {
        const color = String(req.body.color ?? "").trim();
        if (!COLOR_PATTERN.test(color)) {
          return res.status(400).json({ error: "Color must be a #rrggbb hex value" });
        }
        updates.color = color.toLowerCase();
      }

      if (updates.name === undefined && updates.color === undefined) {
        return res.status(400).json({ error: "Nothing to update" });
      }

      const [updated] = await db
        .update(labels)
        .set(updates)
        .where(and(eq(labels.id, id), eq(labels.userId, userId)))
        .returning();

      if (!updated) return res.status(404).json({ error: "Label not found" });
      res.json(updated);
    } catch (error: any) {
      if (isUniqueViolation(error)) {
        return res.status(409).json({ error: "A label with that name already exists" });
      }
      console.error("[Labels] Update error:", error);
      res.status(500).json({ error: "Failed to update label" });
    }
  });

  // Deleting a label is allowed for the platform admin (any tenant) and the
  // owner (their own tenant only). Agents cannot delete labels.
  app.delete("/api/labels/:id", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const id = parseId(req.params.id);
      if (!id) return res.status(400).json({ error: "Invalid label id" });

      const isAdmin = req.user?.role === "admin";
      const ownerId = effectiveUserId(req);

      const [deleted] = await db
        .delete(labels)
        .where(isAdmin ? eq(labels.id, id) : and(eq(labels.id, id), eq(labels.userId, ownerId)))
        .returning({ id: labels.id });

      if (!deleted) return res.status(404).json({ error: "Label not found" });
      res.json({ success: true });
    } catch (error: any) {
      console.error("[Labels] Delete error:", error);
      res.status(500).json({ error: "Failed to delete label" });
    }
  });

  // Replace the label set on one conversation (idempotent).
  app.put(
    "/api/chats/:contactPhone/labels",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const userId = effectiveUserId(req);
        const phone = normalizeInboxPhone(req.params.contactPhone);
        if (!phone) {
          return res.status(400).json({ error: "Invalid contact phone number" });
        }

        const channelId = parseId(req.body?.channelId);
        if (!channelId) {
          return res.status(400).json({ error: "channelId is required" });
        }

        const channel = await storage.getChannel(channelId);
        if (!channel || channel.userId !== userId) {
          return res.status(404).json({ error: "Channel not found" });
        }

        const scopeAccess = await loadChatScopeAccess(identityUserId(req), userId);
        if (!scopeAccess.unrestricted) {
          const subject = await loadChatScopeSubject(userId, channel.id, phone);
          if (!chatMatchesScope(scopeAccess, subject)) {
            return res.status(403).json({
              error: chatScopeForbiddenMessage(),
              code: "CHAT_OUT_OF_SCOPE",
            });
          }
        }

        const rawIds = req.body?.labelIds;
        if (!Array.isArray(rawIds)) {
          return res.status(400).json({ error: "labelIds must be an array" });
        }
        const labelIds = Array.from(
          new Set(rawIds.map((value) => parseId(value)).filter((id): id is number => id !== null))
        );
        if (labelIds.length > MAX_LABELS_PER_CHAT) {
          return res
            .status(400)
            .json({ error: `At most ${MAX_LABELS_PER_CHAT} labels per conversation` });
        }

        // Only labels owned by this tenant may be applied.
        if (labelIds.length > 0) {
          const owned = await db
            .select({ id: labels.id })
            .from(labels)
            .where(and(eq(labels.userId, userId), inArray(labels.id, labelIds)));
          if (owned.length !== labelIds.length) {
            return res.status(400).json({ error: "One or more labels were not found" });
          }
        }

        const chatContactId = await resolveChatContactId(userId, channel.id, phone);

        await db.transaction(async (tx) => {
          if (labelIds.length > 0) {
            await tx
              .delete(chatLabels)
              .where(
                and(
                  eq(chatLabels.chatContactId, chatContactId),
                  notInArray(chatLabels.labelId, labelIds)
                )
              );
            await tx
              .insert(chatLabels)
              .values(labelIds.map((labelId) => ({ chatContactId, labelId })))
              .onConflictDoNothing({
                target: [chatLabels.chatContactId, chatLabels.labelId],
              });
          } else {
            await tx.delete(chatLabels).where(eq(chatLabels.chatContactId, chatContactId));
          }
        });

        const applied = await db
          .select({ id: labels.id, name: labels.name, color: labels.color })
          .from(chatLabels)
          .innerJoin(labels, eq(labels.id, chatLabels.labelId))
          .where(eq(chatLabels.chatContactId, chatContactId))
          .orderBy(labels.name);

        res.json({ success: true, contactPhone: phone, contactId: chatContactId, labels: applied });
      } catch (error: any) {
        console.error("[Labels] Apply error:", error);
        res.status(500).json({ error: "Failed to update chat labels" });
      }
    }
  );
}
