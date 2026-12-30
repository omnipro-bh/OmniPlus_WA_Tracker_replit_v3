import type { Express, Response } from "express";
import { and, eq } from "drizzle-orm";
import { db } from "./db";
import { chatContacts, chatMessages, channels } from "@shared/schema";
import { effectiveUserId, requireAuth, type AuthRequest } from "./auth";
import {
  groupChatPhone,
  normalizeGroupId,
  normalizeGroupParticipants,
} from "./inbox-helpers";
import {
  addWhapiGroupParticipants,
  createWhapiGroup,
  getWhapiGroup,
  getWhapiGroupInvite,
  leaveWhapiGroup,
  listWhapiGroups,
  removeWhapiGroupParticipants,
  setWhapiGroupAdmin,
  updateWhapiGroupInfo,
  type WhapiGroup,
} from "./whapi";

/**
 * WhatsApp Group Management (Stage 2 CRM).
 *
 * Read + manage the groups of a connected channel: list, create, rename /
 * describe, add / remove participants, promote / demote admins, read the invite
 * link, and leave. We deliberately do NOT expose "delete group for everyone":
 * leaving is the only removal action, and it is confirmed in the UI.
 *
 * Every route resolves the channel through the tenant (`effectiveUserId`), so an
 * agent operates on the owner's channels exactly like the rest of the Inbox.
 */

const MAX_SUBJECT = 100;
const MAX_DESCRIPTION = 512;
// Group avatars follow the same 24h profile refresh window as 1:1 contacts.
const GROUP_AVATAR_TTL_MS = 24 * 60 * 60 * 1000;

/** Neutral, provider-agnostic error surfaced to the browser. */
function groupError(res: Response, error: any, fallback: string) {
  const status = Number(error?.status ?? 0);
  if (status === 404) {
    return res.status(404).json({ error: "Group or participant not found." });
  }
  if (status === 403) {
    return res
      .status(403)
      .json({ error: "You don't have permission to do that in this group." });
  }
  if (status === 409) {
    return res.status(409).json({ error: "That participant is already in the group." });
  }
  console.error("[Groups]", fallback, "→", error?.message ?? error);
  return res.status(502).json({ error: fallback });
}

async function resolveChannel(req: AuthRequest, rawChannelId: unknown) {
  const channelId = Number(String(rawChannelId ?? "").trim());
  if (!Number.isFinite(channelId) || channelId <= 0) return null;
  const [channel] = await db.select().from(channels).where(eq(channels.id, channelId)).limit(1);
  if (!channel || channel.userId !== effectiveUserId(req)) return null;
  if (channel.provider !== "whapi" || !channel.whapiChannelToken) return null;
  return channel;
}

/** Public shape sent to the client (never leaks provider naming). */
function publicGroup(group: WhapiGroup, groupJid: string) {
  return {
    id: group.id || groupJid,
    name: group.name,
    description: group.description ?? null,
    profilePicUrl: group.profilePicUrl,
    participantsCount: group.participantsCount ?? group.participants.length,
    createdAt: group.createdAt ?? null,
    amAdmin: group.amAdmin ?? null,
    participants: group.participants.map((participant) => ({
      id: participant.id,
      name: participant.name,
      isAdmin: participant.isAdmin,
    })),
  };
}

export function registerGroupRoutes(app: Express) {
  // List the channel's groups.
  app.get("/api/groups", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const channel = await resolveChannel(req, req.query.channelId);
      if (!channel) return res.status(404).json({ error: "Channel not found" });

      const groups = await listWhapiGroups(channel.whapiChannelToken!, {
        count: Number(req.query.count ?? 200) || 200,
        ourId: channel.phone,
      });

      res.json({
        groups: groups
          .filter((group) => group.id)
          .map((group) => ({
            id: group.id,
            name: group.name,
            description: group.description ?? null,
            profilePicUrl: group.profilePicUrl,
            participantsCount: group.participantsCount ?? group.participants.length,
            createdAt: group.createdAt ?? null,
            amAdmin: group.amAdmin ?? null,
          })),
      });
    } catch (error: any) {
      groupError(res, error, "Could not load groups. Try again.");
    }
  });

  // One group's details + participants.
  app.get("/api/groups/:groupId", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const channel = await resolveChannel(req, req.query.channelId);
      if (!channel) return res.status(404).json({ error: "Channel not found" });
      const groupJid = normalizeGroupId(req.params.groupId);
      if (!groupJid) return res.status(400).json({ error: "Invalid group id" });

      // If we already cache this group in the Inbox and its icon is missing or
      // older than the TTL, ask WHAPI to resync the metadata from WhatsApp.
      const [cached] = await db
        .select({
          profilePicUrl: chatContacts.profilePicUrl,
          profileFetchedAt: chatContacts.profileFetchedAt,
        })
        .from(chatContacts)
        .where(
          and(
            eq(chatContacts.channelId, channel.id),
            eq(chatContacts.contactPhone, groupChatPhone(groupJid))
          )
        )
        .limit(1);
      const fetchedAt = cached?.profileFetchedAt
        ? new Date(cached.profileFetchedAt).getTime()
        : 0;
      const avatarFresh = fetchedAt > 0 && Date.now() - fetchedAt < GROUP_AVATAR_TTL_MS;
      const resync = Boolean(cached) && (!cached.profilePicUrl || !avatarFresh);

      const group = await getWhapiGroup(
        channel.whapiChannelToken!,
        groupJid,
        channel.phone,
        { resync }
      );
      if (!group) return res.status(404).json({ error: "Group not found" });

      res.json({ group: publicGroup(group, groupJid) });
    } catch (error: any) {
      groupError(res, error, "Could not load the group. Try again.");
    }
  });

  // Create a group with at least one participant.
  app.post("/api/groups", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const channel = await resolveChannel(req, req.body?.channelId);
      if (!channel) return res.status(404).json({ error: "Channel not found" });

      const subject = String(req.body?.subject ?? "").trim();
      if (!subject) return res.status(400).json({ error: "Group name is required" });
      if (subject.length > MAX_SUBJECT) {
        return res.status(400).json({ error: `Group name is too long (max ${MAX_SUBJECT}).` });
      }

      const participants = normalizeGroupParticipants(req.body?.participants);
      if (participants.length === 0) {
        return res
          .status(400)
          .json({ error: "Add at least one participant to create a group." });
      }

      const created = await createWhapiGroup(channel.whapiChannelToken!, subject, participants);
      if (!created.id) {
        return res.status(502).json({ error: "The group was created but could not be read back." });
      }

      const groupJid = created.id.includes("@") ? created.id : `${created.id}@g.us`;
      const phone = groupChatPhone(groupJid);
      const now = new Date();

      // Make it visible in the Inbox Groups tab immediately.
      await db
        .insert(chatContacts)
        .values({
          userId,
          channelId: channel.id,
          provider: "whapi",
          contactPhone: phone,
          contactName: created.name ?? subject,
          isGroup: true,
          lastSyncedAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [chatContacts.channelId, chatContacts.contactPhone],
          set: {
            contactName: created.name ?? subject,
            isGroup: true,
            lastSyncedAt: now,
            updatedAt: now,
          },
        });

      res.json({
        success: true,
        group: {
          id: groupJid,
          name: created.name ?? subject,
          participantsCount: created.participants.length,
        },
      });
    } catch (error: any) {
      groupError(res, error, "Could not create the group. Try again.");
    }
  });

  // Rename a group and/or change its description.
  app.put("/api/groups/:groupId", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const channel = await resolveChannel(req, req.body?.channelId);
      if (!channel) return res.status(404).json({ error: "Channel not found" });
      const groupJid = normalizeGroupId(req.params.groupId);
      if (!groupJid) return res.status(400).json({ error: "Invalid group id" });

      const patch: { subject?: string; description?: string } = {};
      if (req.body?.subject !== undefined) {
        const subject = String(req.body.subject ?? "").trim();
        if (!subject) return res.status(400).json({ error: "Group name is required" });
        if (subject.length > MAX_SUBJECT) {
          return res.status(400).json({ error: `Group name is too long (max ${MAX_SUBJECT}).` });
        }
        patch.subject = subject;
      }
      if (req.body?.description !== undefined) {
        const description = String(req.body.description ?? "").trim();
        if (description.length > MAX_DESCRIPTION) {
          return res
            .status(400)
            .json({ error: `Description is too long (max ${MAX_DESCRIPTION}).` });
        }
        patch.description = description;
      }
      if (patch.subject === undefined && patch.description === undefined) {
        return res.status(400).json({ error: "Nothing to update" });
      }

      await updateWhapiGroupInfo(channel.whapiChannelToken!, groupJid, patch);

      if (patch.subject !== undefined) {
        await db
          .update(chatContacts)
          .set({ contactName: patch.subject, updatedAt: new Date() })
          .where(
            and(
              eq(chatContacts.userId, userId),
              eq(chatContacts.channelId, channel.id),
              eq(chatContacts.contactPhone, groupChatPhone(groupJid))
            )
          );
      }

      res.json({ success: true });
    } catch (error: any) {
      groupError(res, error, "Could not update the group. Try again.");
    }
  });

  // Add participants.
  app.post(
    "/api/groups/:groupId/participants",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const channel = await resolveChannel(req, req.body?.channelId);
        if (!channel) return res.status(404).json({ error: "Channel not found" });
        const groupJid = normalizeGroupId(req.params.groupId);
        if (!groupJid) return res.status(400).json({ error: "Invalid group id" });

        const participants = normalizeGroupParticipants(req.body?.participants);
        if (participants.length === 0) {
          return res.status(400).json({ error: "Enter at least one valid phone number." });
        }

        const result = await addWhapiGroupParticipants(
          channel.whapiChannelToken!,
          groupJid,
          participants
        );
        res.json({ success: true, result });
      } catch (error: any) {
        groupError(res, error, "Could not add participants. Try again.");
      }
    }
  );

  // Remove participants.
  app.delete(
    "/api/groups/:groupId/participants",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const channel = await resolveChannel(req, req.body?.channelId);
        if (!channel) return res.status(404).json({ error: "Channel not found" });
        const groupJid = normalizeGroupId(req.params.groupId);
        if (!groupJid) return res.status(400).json({ error: "Invalid group id" });

        const participants = normalizeGroupParticipants(req.body?.participants);
        if (participants.length === 0) {
          return res.status(400).json({ error: "Select at least one participant." });
        }

        await removeWhapiGroupParticipants(channel.whapiChannelToken!, groupJid, participants);
        res.json({ success: true });
      } catch (error: any) {
        groupError(res, error, "Could not remove participants. Try again.");
      }
    }
  );

  // Promote participants to admin.
  app.patch(
    "/api/groups/:groupId/admins",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const channel = await resolveChannel(req, req.body?.channelId);
        if (!channel) return res.status(404).json({ error: "Channel not found" });
        const groupJid = normalizeGroupId(req.params.groupId);
        if (!groupJid) return res.status(400).json({ error: "Invalid group id" });

        const participants = normalizeGroupParticipants(req.body?.participants);
        if (participants.length === 0) {
          return res.status(400).json({ error: "Select at least one participant." });
        }

        await setWhapiGroupAdmin(channel.whapiChannelToken!, groupJid, participants, true);
        res.json({ success: true });
      } catch (error: any) {
        groupError(res, error, "Could not promote the participant. Try again.");
      }
    }
  );

  // Demote participants from admin.
  app.delete(
    "/api/groups/:groupId/admins",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const channel = await resolveChannel(req, req.body?.channelId);
        if (!channel) return res.status(404).json({ error: "Channel not found" });
        const groupJid = normalizeGroupId(req.params.groupId);
        if (!groupJid) return res.status(400).json({ error: "Invalid group id" });

        const participants = normalizeGroupParticipants(req.body?.participants);
        if (participants.length === 0) {
          return res.status(400).json({ error: "Select at least one participant." });
        }

        await setWhapiGroupAdmin(channel.whapiChannelToken!, groupJid, participants, false);
        res.json({ success: true });
      } catch (error: any) {
        groupError(res, error, "Could not demote the participant. Try again.");
      }
    }
  );

  // The group's invite link.
  app.get(
    "/api/groups/:groupId/invite",
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const channel = await resolveChannel(req, req.query.channelId);
        if (!channel) return res.status(404).json({ error: "Channel not found" });
        const groupJid = normalizeGroupId(req.params.groupId);
        if (!groupJid) return res.status(400).json({ error: "Invalid group id" });

        const invite = await getWhapiGroupInvite(channel.whapiChannelToken!, groupJid);
        res.json(invite);
      } catch (error: any) {
        groupError(res, error, "Could not get the invite link. Try again.");
      }
    }
  );

  // Leave a group. This also removes the group's local rows so it disappears
  // from the Inbox (the UI confirms this before calling).
  app.delete("/api/groups/:groupId", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = effectiveUserId(req);
      const channel = await resolveChannel(req, req.query.channelId ?? req.body?.channelId);
      if (!channel) return res.status(404).json({ error: "Channel not found" });
      const groupJid = normalizeGroupId(req.params.groupId);
      if (!groupJid) return res.status(400).json({ error: "Invalid group id" });
      const phone = groupChatPhone(groupJid);

      await leaveWhapiGroup(channel.whapiChannelToken!, groupJid);

      await db
        .delete(chatMessages)
        .where(
          and(
            eq(chatMessages.userId, userId),
            eq(chatMessages.channelId, channel.id),
            eq(chatMessages.contactPhone, phone)
          )
        );
      await db
        .delete(chatContacts)
        .where(
          and(
            eq(chatContacts.userId, userId),
            eq(chatContacts.channelId, channel.id),
            eq(chatContacts.contactPhone, phone)
          )
        );

      res.json({ success: true, left: true });
    } catch (error: any) {
      groupError(res, error, "Could not leave the group. Try again.");
    }
  });
}
