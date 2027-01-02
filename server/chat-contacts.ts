import type { Express, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { effectiveUserId, requireAuth, type AuthRequest } from "./auth";
import { parseChatStatus } from "./inbox-helpers";

/**
 * Read-only CRM contact directory (Stage 3).
 *
 * Lists `chat_contacts` — every conversation the inbox knows about — with the
 * profile, notes, labels and assignment already stored for it. There is no
 * write path here yet; editing stays in the Inbox profile panel.
 *
 * The route is `/api/chat-contacts` on purpose: `/api/contacts/:id` already
 * belongs to phonebook contacts.
 */

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

function parseLimit(value: unknown): number {
  const limit = parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(limit) || limit <= 0) return DEFAULT_LIMIT;
  return Math.min(limit, MAX_LIMIT);
}

function parseOffset(value: unknown): number {
  const offset = parseInt(String(value ?? ""), 10);
  return Number.isFinite(offset) && offset > 0 ? offset : 0;
}

export function registerChatContactRoutes(app: Express) {
  app.get("/api/chat-contacts", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const limit = parseLimit(req.query.limit);
      const offset = parseOffset(req.query.offset);
      const term = String(req.query.search ?? "").trim();
      const channelId = parseInt(String(req.query.channelId ?? ""), 10);
      const hasChannel = Number.isFinite(channelId) && channelId > 0;

      const channelClause = hasChannel ? sql`AND ct.channel_id = ${channelId}` : sql``;
      const searchClause = term
        ? sql`AND (
            ct.contact_phone ILIKE ${`%${term}%`}
            OR ct.contact_name ILIKE ${`%${term}%`}
          )`
        : sql``;

      const countResult = await db.execute(sql`
        SELECT COUNT(*)::int AS total
        FROM chat_contacts ct
        WHERE ct.user_id = ${userId} ${channelClause} ${searchClause}
      `);
      const total = Number(
        (((countResult as any).rows ?? []) as Array<Record<string, unknown>>)[0]?.total ?? 0
      );

      const result = await db.execute(sql`
        SELECT
          ct.id,
          ct.channel_id AS "channelId",
          ch.label AS "channelLabel",
          ct.contact_phone AS "contactPhone",
          ct.contact_name AS "contactName",
          ct.profile_pic_url AS "profilePicUrl",
          ct.about,
          ct.notes,
          ct.tags,
          ct.assigned_to AS "assignedTo",
          a.name AS "assignedToName",
          COALESCE(ct.status, 'open') AS status,
          ct.last_message_at AS "lastMessageAt"
        FROM chat_contacts ct
        JOIN channels ch ON ch.id = ct.channel_id
        LEFT JOIN users a ON a.id = ct.assigned_to
        WHERE ct.user_id = ${userId} ${channelClause} ${searchClause}
        ORDER BY COALESCE(ct.last_message_at, ct.created_at) DESC NULLS LAST, ct.id DESC
        LIMIT ${limit} OFFSET ${offset}
      `);

      const rows = ((result as any).rows ?? []) as Array<Record<string, unknown>>;
      const ids = rows.map((row) => Number(row.id)).filter((id) => Number.isFinite(id));

      const labelsByContact = new Map<
        number,
        Array<{ id: number; name: string; color: string }>
      >();
      if (ids.length > 0) {
        const labelResult = await db.execute(sql`
          SELECT cl.chat_contact_id AS "contactId", l.id, l.name, l.color
          FROM chat_labels cl
          JOIN labels l ON l.id = cl.label_id
          WHERE cl.chat_contact_id IN (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `
          )})
          ORDER BY l.name
        `);
        for (const row of (((labelResult as any).rows ?? []) as Array<
          Record<string, unknown>
        >)) {
          const contactId = Number(row.contactId);
          const list = labelsByContact.get(contactId) ?? [];
          list.push({
            id: Number(row.id),
            name: String(row.name ?? ""),
            color: String(row.color ?? "#6366f1"),
          });
          labelsByContact.set(contactId, list);
        }
      }

      const hasMore = offset + rows.length < total;
      res.json({
        total,
        limit,
        offset,
        hasMore,
        nextOffset: hasMore ? offset + rows.length : null,
        contacts: rows.map((row) => ({
          id: Number(row.id),
          channelId: Number(row.channelId),
          channelLabel: String(row.channelLabel ?? ""),
          contactPhone: String(row.contactPhone ?? ""),
          contactName: (row.contactName as string | null) ?? null,
          profilePicUrl: (row.profilePicUrl as string | null) ?? null,
          about: (row.about as string | null) ?? null,
          notes: (row.notes as string | null) ?? null,
          tags: Array.isArray(row.tags) ? (row.tags as string[]) : null,
          assignedTo: row.assignedTo == null ? null : Number(row.assignedTo),
          assignedToName: (row.assignedToName as string | null) ?? null,
          status: parseChatStatus(row.status),
          lastMessageAt: row.lastMessageAt ? new Date(row.lastMessageAt as any).toISOString() : null,
          labels: labelsByContact.get(Number(row.id)) ?? [],
        })),
      });
    } catch (error: any) {
      console.error("[ChatContacts] List error:", error);
      res.status(500).json({ error: "Failed to load contacts" });
    }
  });
}
