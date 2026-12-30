import { storage } from "./storage";

// Default WHAPI project ID (can be overridden in settings)
const DEFAULT_WHAPI_PROJECT_ID = "HPN0HOhFfDL1GFg154Pl";

// Channel-scoped API host (the partner/manager host is only used for channel
// provisioning). Read endpoints below use the channel token, like the senders.
const WHAPI_GATE_URL = "https://gate.whapi.cloud";

function channelAuthHeader(channelToken: string): string {
  return channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
}

async function readWhapiJson(path: string, channelToken: string): Promise<any> {
  const response = await fetch(`${WHAPI_GATE_URL}${path}`, {
    headers: {
      Authorization: channelAuthHeader(channelToken),
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    let errorData: any = {};
    try {
      errorData = JSON.parse(errorText);
    } catch {
      errorData = { rawError: errorText };
    }
    const message =
      errorData?.error?.message ||
      errorData?.error ||
      errorData?.message ||
      `WHAPI request failed (status ${response.status})`;
    const error: any = new Error(
      typeof message === "string" ? message : JSON.stringify(message)
    );
    error.status = response.status;
    throw error;
  }

  return await response.json();
}

/**
 * Perform a state-changing WHAPI request (POST/PUT/PATCH/DELETE) and parse the
 * JSON response. WHAPI returns `{ success: true }` for most action endpoints and
 * a `{ error: { code, message, details } }` envelope on failure; the message is
 * lifted onto the thrown Error so callers can surface it (after neutralising
 * provider wording).
 */
async function writeWhapiJson(
  path: string,
  channelToken: string,
  options: { method: string; body?: unknown }
): Promise<any> {
  const response = await fetch(`${WHAPI_GATE_URL}${path}`, {
    method: options.method,
    headers: {
      Authorization: channelAuthHeader(channelToken),
      Accept: "application/json",
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    let errorData: any = {};
    try {
      errorData = JSON.parse(errorText);
    } catch {
      errorData = { rawError: errorText };
    }
    const message =
      errorData?.error?.message ||
      errorData?.error ||
      errorData?.message ||
      `WHAPI request failed (status ${response.status})`;
    const error: any = new Error(
      typeof message === "string" ? message : JSON.stringify(message)
    );
    error.status = response.status;
    error.details = errorData?.error?.details;
    throw error;
  }

  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** WHAPI chat id for a stored contact: `<digits>@g.us` for groups, else a user JID. */
export function whapiChatId(contactPhone: string, isGroup: boolean): string {
  const digits = contactPhone.replace(/[^0-9]/g, "");
  return isGroup ? `${digits}@g.us` : `${digits}@s.whatsapp.net`;
}

/** React to (or, with an empty emoji, remove a reaction from) a message. */
export async function reactToWhapiMessage(
  channelToken: string,
  messageId: string,
  emoji: string
): Promise<any> {
  const path = `/messages/${encodeURIComponent(messageId)}/reaction`;
  return emoji
    ? writeWhapiJson(path, channelToken, { method: "PUT", body: { emoji } })
    : writeWhapiJson(path, channelToken, { method: "DELETE" });
}

/** Delete (revoke) a message for everyone. */
export async function deleteWhapiMessage(
  channelToken: string,
  messageId: string
): Promise<any> {
  return writeWhapiJson(`/messages/${encodeURIComponent(messageId)}`, channelToken, {
    method: "DELETE",
  });
}

/** Star or unstar a message. */
export async function starWhapiMessage(
  channelToken: string,
  messageId: string,
  starred: boolean
): Promise<any> {
  return writeWhapiJson(`/messages/${encodeURIComponent(messageId)}/star`, channelToken, {
    method: "PUT",
    body: { starred },
  });
}

/** Pin a message for a duration (`day` | `week` | `month`). */
export async function pinWhapiMessage(
  channelToken: string,
  messageId: string,
  time: "day" | "week" | "month" = "day"
): Promise<any> {
  return writeWhapiJson(`/messages/${encodeURIComponent(messageId)}/pin`, channelToken, {
    method: "POST",
    body: { time },
  });
}

/** Unpin a message. */
export async function unpinWhapiMessage(
  channelToken: string,
  messageId: string
): Promise<any> {
  return writeWhapiJson(`/messages/${encodeURIComponent(messageId)}/pin`, channelToken, {
    method: "DELETE",
  });
}

/** Forward a message to another chat (bare number or chat id). */
export async function forwardWhapiMessage(
  channelToken: string,
  messageId: string,
  to: string
): Promise<any> {
  return writeWhapiJson(`/messages/${encodeURIComponent(messageId)}`, channelToken, {
    method: "POST",
    body: { to, force: true },
  });
}

/**
 * Apply chat-level settings (`PATCH /chats/{ChatID}`): pin, mute, mark
 * read/unread and disappearing-message TTL. Only the provided keys are sent.
 */
export async function patchWhapiChat(
  channelToken: string,
  chatId: string,
  patch: {
    pin?: boolean;
    muteUntil?: number;
    markUnread?: boolean;
    ephemeral?: "none" | "day" | "week" | "quarter";
  }
): Promise<any> {
  const body: Record<string, unknown> = {};
  if (patch.pin !== undefined) body.pin = patch.pin;
  if (patch.muteUntil !== undefined) body.mute_until = patch.muteUntil;
  if (patch.markUnread !== undefined) body.mark_unread = patch.markUnread;
  if (patch.ephemeral !== undefined) body.ephemeral = patch.ephemeral;
  const encoded = encodeURIComponent(chatId).replace(/%40/g, "@");
  return writeWhapiJson(`/chats/${encoded}`, channelToken, { method: "PATCH", body });
}

/**
 * List the channel's chats, newest activity first. WHAPI mixes private
 * contacts, groups, newsletters and LID-addressed chats in this response; the
 * inbox filters them down with `normalizeInboxPhone`.
 */
export async function listWhapiChats(channelToken: string, count: number = 100): Promise<any[]> {
  const data = await readWhapiJson(`/chats?count=${Math.min(Math.max(count, 1), 200)}`, channelToken);
  return Array.isArray(data?.chats) ? data.chats : [];
}

/**
 * List the channel's contacts (`GET /contacts`). This is the only WHAPI endpoint
 * that exposes the LID of a migrated contact (`{ id: "973…", lid: "268…@lid" }`),
 * which the history sync needs because `/messages/list` returns nothing for the
 * phone JID of such a chat. The inbox treats this as enrichment, so a failure
 * (402 on a trial plan, 429 while throttled) degrades to an empty list.
 */
export async function listWhapiContacts(
  channelToken: string,
  count: number = 200
): Promise<Array<{ id: string; lid: string | null; name: string | null }>> {
  let data: any;
  try {
    data = await readWhapiJson(
      `/contacts?count=${Math.min(Math.max(count, 1), 500)}`,
      channelToken
    );
  } catch {
    return [];
  }

  const list: any[] = Array.isArray(data?.contacts)
    ? data.contacts
    : Array.isArray(data)
      ? data
      : [];

  return list.flatMap((contact: any) => {
    const id = typeof contact?.id === "string" ? contact.id.trim() : "";
    if (!id) return [];
    const lid = typeof contact?.lid === "string" ? contact.lid.trim() : "";
    const name =
      typeof contact?.pushname === "string"
        ? contact.pushname.trim()
        : typeof contact?.name === "string"
          ? contact.name.trim()
          : "";
    return [{ id, lid: lid || null, name: name || null }];
  });
}

/** Result of `POST /contacts/sync`. */
export interface WhapiContactsSyncResult {
  ok: boolean;
  received: number;
  created: number;
  updated: number;
  skipped: number;
  /** HTTP status on failure (409 when a sync is already running or the session changed), or null on success/transport error. */
  status: number | null;
}

function nonNegativeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

/**
 * Re-import the linked account's saved address book (`POST /contacts/sync`).
 *
 * WHAPI waits for the import to finish and returns how many saved contacts were
 * received, created, updated and skipped; an absent contact is left untouched.
 * The request is slow and state-changing, so callers only use it from explicit
 * manual actions (never the periodic sync). A 409 means an import is already in
 * progress (or the session changed) and is treated as a soft failure.
 */
export async function syncWhapiContacts(
  channelToken: string
): Promise<WhapiContactsSyncResult> {
  try {
    const data = await writeWhapiJson("/contacts/sync", channelToken, { method: "POST" });
    return {
      ok: true,
      received: nonNegativeCount(data?.received),
      created: nonNegativeCount(data?.created),
      updated: nonNegativeCount(data?.updated),
      skipped: nonNegativeCount(data?.skipped),
      status: null,
    };
  } catch (error: any) {
    const status = typeof error?.status === "number" ? error.status : null;
    console.warn(
      `[Contacts] POST /contacts/sync failed (${status ?? "transport error"}): ${
        error?.message ?? ""
      }`
    );
    return { ok: false, received: 0, created: 0, updated: 0, skipped: 0, status };
  }
}

/** Result of `GET /business/limits/reachout_timelock`. */
export interface WhapiReachoutTimelock {
  /** True when the gateway answered; false means the check itself failed. */
  ok: boolean;
  isRestricted: boolean;
  /** Unix timestamp in seconds when the restriction ends, or null when not reported. */
  restrictedUntil: number | null;
  restrictionType: string | null;
  status: number | null;
}

/**
 * Read the account's current reachout restriction. `restriction_type` is
 * `bulk_messaging` when WhatsApp has limited bulk messaging (other values are
 * account-quality or commerce restrictions, and `default` means none).
 */
export async function getWhapiReachoutTimelock(
  channelToken: string
): Promise<WhapiReachoutTimelock> {
  try {
    const data = await readWhapiJson("/business/limits/reachout_timelock", channelToken);
    return {
      ok: true,
      isRestricted: data?.is_restricted === true,
      restrictedUntil:
        typeof data?.restricted_until === "number" &&
        Number.isFinite(data.restricted_until) &&
        data.restricted_until > 0
          ? data.restricted_until
          : null,
      restrictionType:
        typeof data?.restriction_type === "string" && data.restriction_type.trim()
          ? data.restriction_type.trim()
          : null,
      status: null,
    };
  } catch (error: any) {
    const status = typeof error?.status === "number" ? error.status : null;
    console.warn(
      `[Timelock] GET /business/limits/reachout_timelock failed (${
        status ?? "transport error"
      }): ${error?.message ?? ""}`
    );
    return {
      ok: false,
      isRestricted: false,
      restrictedUntil: null,
      restrictionType: null,
      status,
    };
  }
}

/** Result of a single-contact LID lookup. */
export interface WhapiContactLid {
  /** True when the gateway answered (even if the contact has no LID). */
  ok: boolean;
  lid: string | null;
}

/**
 * Resolve one contact's LID (`GET /contacts/{id}`).
 *
 * The bulk `GET /contacts` list only contains contacts the account has saved —
 * on a busy channel it covers barely half of the chats — so a LID-migrated chat
 * can be missing from it. The per-contact endpoint resolves any chat the
 * gateway knows and is the reliable fallback for the history sync.
 *
 * `ok: false` means the request itself failed (402/429/network) and the caller
 * must retry later; `ok: true, lid: null` is a definitive "no LID".
 */
export async function getWhapiContactLid(
  channelToken: string,
  contactId: string
): Promise<WhapiContactLid> {
  const encoded = encodeURIComponent(contactId).replace(/%40/g, "@");
  try {
    const data = await readWhapiJson(`/contacts/${encoded}`, channelToken);
    const lid = typeof data?.lid === "string" ? data.lid.trim() : "";
    return { ok: true, lid: /^[0-9]+@lid$/.test(lid) ? lid : null };
  } catch (error: any) {
    // A 404 is definitive: this id has no contact/LID (groups, deleted
    // contacts). Only transport/quota failures are worth retrying.
    if (error?.status === 404) return { ok: true, lid: null };
    return { ok: false, lid: null };
  }
}

/**
 * Read the channel's settings (`GET /settings`).
 *
 * Returns null when the gateway cannot answer, so callers can treat the
 * settings as "unknown" instead of failing the request.
 */
export async function getWhapiChannelSettings(channelToken: string): Promise<any | null> {
  try {
    return await readWhapiJson("/settings", channelToken);
  } catch {
    return null;
  }
}

/** Absolute URL of this app's WHAPI inbox webhook receiver. */
export function whapiInboxWebhookUrl(
  appOrigin = process.env.APP_ORIGIN || "https://wt.omniplus-bh.com"
): string {
  return `${appOrigin.replace(/\/+$/, "")}/webhooks/whapi`;
}

/**
 * Make sure the channel delivers `messages` (post + patch) and `statuses` to
 * this app.
 *
 * Without a registered webhook WHAPI only answers history pulls, so a live
 * message stays invisible until the agent clicks "Load More"/"Sync". The
 * channel starts with an empty webhook list, and a reconnect can clear it, so
 * this is re-asserted on every sync cycle. `PATCH /settings` replaces the whole
 * webhook list: read it first and only append/repair our entry so workflow or
 * other consumer hooks survive.
 */
export async function ensureWhapiInboxWebhook(
  channelToken: string,
  webhookUrl = whapiInboxWebhookUrl()
): Promise<{ ok: boolean; changed: boolean }> {
  try {
    const settings = await getWhapiChannelSettings(channelToken);
    if (!settings) return { ok: false, changed: false };

    const current: any[] = Array.isArray(settings.webhooks) ? settings.webhooks : [];
    const index = current.findIndex((hook) => String(hook?.url ?? "") === webhookUrl);
    const existing = index >= 0 ? current[index] : null;
    const existingEvents: any[] = Array.isArray(existing?.events) ? existing.events : [];
    const has = (type: string, method = "post") =>
      existingEvents.some((event) => event?.type === type && event?.method === method);

    const required = [
      { type: "messages", method: "post" },
      // `messages.patch` carries the full RSVP list for events (with the
      // GOING / NOT_GOING value); without it the response status is lost.
      { type: "messages", method: "patch" },
      { type: "statuses", method: "post" },
      // Call-log events (`calls.post`) drive the call rows in the thread.
      { type: "calls", method: "post" },
    ];

    if (existing && required.every((want) => has(want.type, want.method))) {
      return { ok: true, changed: false };
    }

    const events = [
      ...required.filter((want) => !has(want.type, want.method)),
      ...existingEvents,
    ];
    const repaired = { ...(existing ?? {}), url: webhookUrl, mode: "body", events };
    const webhooks =
      index >= 0
        ? current.map((hook, position) => (position === index ? repaired : hook))
        : [...current, repaired];

    const response = await fetch(`${WHAPI_GATE_URL}/settings`, {
      method: "PATCH",
      headers: {
        Authorization: channelAuthHeader(channelToken),
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      // Retry failed deliveries so a restart or deploy cannot drop a message.
      body: JSON.stringify({ webhooks, callback_persist: true }),
    });

    return { ok: response.ok, changed: response.ok };
  } catch {
    return { ok: false, changed: false };
  }
}

/**
 * Enable/disable full-history caching (`PATCH /settings`).
 *
 * `full_history` is a channel setting, not a per-request flag: when it is
 * false, WhatsApp only caches messages from around the moment the channel was
 * linked, so older conversations are simply absent from `/messages/list`.
 * Enabling it on an already-authorized channel takes effect on the next
 * authorization (logout + QR scan).
 *
 * The API docs note that omitted default-valued settings reset to their
 * defaults; `webhooks` and `media` are preserved when omitted, so sending only
 * `full_history` is safe.
 */
export async function setWhapiFullHistory(
  channelToken: string,
  enabled: boolean
): Promise<{ ok: boolean; fullHistory: boolean | null }> {
  try {
    const response = await fetch(`${WHAPI_GATE_URL}/settings`, {
      method: "PATCH",
      headers: {
        Authorization: channelAuthHeader(channelToken),
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ full_history: enabled }),
    });

    if (!response.ok) return { ok: false, fullHistory: null };

    const data = await response.json().catch(() => ({}));
    const value = typeof data?.full_history === "boolean" ? data.full_history : null;
    return { ok: true, fullHistory: value };
  } catch {
    return { ok: false, fullHistory: null };
  }
}

/** Public WhatsApp profile fields we keep locally (Stage 2 CRM basics). */
export interface WhapiContactProfile {
  name: string | null;
  about: string | null;
  profilePicUrl: string | null;
}

/** Result of a `GET /contacts/{id}/profile` lookup. */
export interface WhapiContactProfileResult {
  profile: WhapiContactProfile | null;
  /** HTTP status of a failed request (402 quota, 404 privacy/unknown, 429 rate limit), or null on success/transport error. */
  status: number | null;
  /** Provider error text (for logs/diagnostics; never shown raw to users). */
  error: string | null;
  /** True when the provider answered 2xx but returned no displayable profile fields. */
  empty: boolean;
}

/** Result of a `GET /groups/{id}` lookup, including failure diagnostics. */
export interface WhapiGroupResult {
  group: WhapiGroup | null;
  /** HTTP status on failure (402 quota, 404 deleted/hidden, 429 rate limit), or null on success/transport error. */
  status: number | null;
  /** Provider error text (for logs/diagnostics; never shown raw to users). */
  error: string | null;
  /** True when the provider answered 2xx but returned no usable group metadata. */
  empty: boolean;
}

function profileText(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text : null;
}

/** A WhatsApp group's public metadata (subject + icon). */
export interface WhapiGroup {
  /** Group JID, e.g. `1203…@g.us`. */
  id: string;
  name: string | null;
  profilePicUrl: string | null;
  /** Participants, when the response includes them (GET /groups/{id}). */
  participants: Array<{ id: string; name: string | null; isAdmin: boolean }>;
  /** Optional extras present on GET /groups/{id}. */
  description?: string | null;
  participantsCount?: number;
  createdAt?: string | null;
  /** True when our connected account holds admin/creator rank in the group. */
  amAdmin?: boolean;
  inviteCode?: string | null;
}

/** Normalise a participant id that may be a plain JID, a phone, or an object. */
function identityText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object") {
    const candidate = (value as any).id ?? (value as any).phone ?? (value as any).wa_id;
    if (typeof candidate === "string") return candidate.trim();
  }
  return "";
}

/** Parse the `rank`/`is_admin`/`admin` trio WHAPI uses across group responses. */
function participantIsAdmin(participant: any): boolean {
  const rank = String(participant?.rank ?? participant?.admin ?? "").toLowerCase();
  return (
    participant?.is_admin === true ||
    rank === "admin" ||
    rank === "superadmin" ||
    rank === "creator"
  );
}

/** Normalise `GET /groups/{id}` and the list entries into one shape. */
function toWhapiGroup(data: any, ourId?: string | null): WhapiGroup {
  const rawParticipants = Array.isArray(data?.participants) ? data.participants : [];
  const participants: Array<{ id: string; name: string | null; isAdmin: boolean }> = [];
  for (const participant of rawParticipants) {
    const id = identityText(participant?.id) || identityText(participant);
    if (!id) continue;
    participants.push({
      id,
      name: profileText(participant?.name) || profileText(participant?.push_name),
      isAdmin: participantIsAdmin(participant),
    });
  }

  const ourDigits = String(ourId ?? "").replace(/\D/g, "");
  const me = ourDigits
    ? participants.find((participant) => participant.id.replace(/\D/g, "") === ourDigits)
    : undefined;

  return {
    id: typeof data?.id === "string" ? data.id : "",
    name: profileText(data?.name) || profileText(data?.subject),
    // WHAPI group endpoints return the icon as `pic`/`pic_full`; `chat_pic` is
    // the `/chats` list field for 1:1 avatars. Keep the latter as a fallback.
    profilePicUrl:
      profileText(data?.pic) ||
      profileText(data?.pic_full) ||
      profileText(data?.chat_pic) ||
      profileText(data?.chat_pic_full),
    participants,
    description: profileText(data?.description),
    participantsCount:
      typeof data?.participants_count === "number"
        ? data.participants_count
        : participants.length,
    createdAt:
      typeof data?.created_at === "number"
        ? new Date(data.created_at * 1000).toISOString()
        : null,
    amAdmin: me ? me.isAdmin : undefined,
    inviteCode: profileText(data?.invite_code),
  };
}

/**
 * Fetch a group's subject, icon and participants (`GET /groups/{id}`) while
 * keeping the HTTP status/error so callers can tell quota/rate limits apart
 * from a deleted group or an empty payload. The id must include the `@g.us`
 * suffix (e.g. `120363…@g.us`).
 */
export async function getWhapiGroupResult(
  channelToken: string,
  groupId: string,
  ourId?: string | null,
  options: { resync?: boolean } = {}
): Promise<WhapiGroupResult> {
  const encoded = encodeURIComponent(groupId).replace(/%40/g, "@");
  // `resync=true` asks WHAPI to refresh the cached group metadata (including an
  // expired `pic`/`pic_full` avatar URL) from WhatsApp before answering.
  const query = options.resync ? "?resync=true" : "";
  try {
    const data = await readWhapiJson(`/groups/${encoded}${query}`, channelToken);
    if (!data || typeof data !== "object") {
      console.warn(`[Groups] GET /groups/${groupId} returned an empty response`);
      return { group: null, status: null, error: "Empty response", empty: true };
    }
    const group = toWhapiGroup(data, ourId);
    const empty =
      !group.name &&
      !group.profilePicUrl &&
      !group.description &&
      group.participants.length === 0 &&
      !group.inviteCode;
    if (empty) {
      console.warn(`[Groups] GET /groups/${groupId} returned no group metadata`);
    }
    return { group, status: null, error: null, empty };
  } catch (error: any) {
    const status = typeof error?.status === "number" ? error.status : null;
    const message = typeof error?.message === "string" ? error.message : null;
    console.warn(
      `[Groups] GET /groups/${groupId} failed (${status ?? "transport error"}): ${
        message ?? ""
      }`
    );
    return {
      group: null,
      status,
      error: message,
      empty: false,
    };
  }
}

/**
 * Fetch a group's subject, icon and participants (`GET /groups/{id}`). Returns
 * null on failure or an empty payload — group metadata is decorative. Callers
 * that need the failure status (profile refresh diagnostics) should use
 * `getWhapiGroupResult`.
 */
export async function getWhapiGroup(
  channelToken: string,
  groupId: string,
  ourId?: string | null,
  options: { resync?: boolean } = {}
): Promise<WhapiGroup | null> {
  const result = await getWhapiGroupResult(channelToken, groupId, ourId, options);
  return result.empty ? null : result.group;
}

/**
 * List the channel's groups (`GET /groups`). Throws on transport/quota failure
 * so the management UI can surface a retry instead of silently showing none.
 */
export async function listWhapiGroups(
  channelToken: string,
  options: { count?: number; offset?: number; ourId?: string | null } = {}
): Promise<WhapiGroup[]> {
  const count = Math.min(Math.max(options.count ?? 100, 1), 500);
  const offset = Math.max(options.offset ?? 0, 0);
  const data = await readWhapiJson(
    `/groups?count=${count}&offset=${offset}`,
    channelToken
  );
  const list: any[] = Array.isArray(data?.groups) ? data.groups : Array.isArray(data) ? data : [];
  return list.map((group) => toWhapiGroup(group, options.ourId));
}

/** Create a group with at least one participant (`POST /groups`). */
export async function createWhapiGroup(
  channelToken: string,
  subject: string,
  participants: string[]
): Promise<{ id: string; name: string | null; participants: string[] }> {
  const data = await writeWhapiJson(`/groups`, channelToken, {
    method: "POST",
    body: { subject, participants },
  });
  return {
    id: typeof data?.id === "string" ? data.id : "",
    name: profileText(data?.name) || profileText(data?.subject),
    participants: Array.isArray(data?.participants)
      ? data.participants.map((p: any) => identityText(p?.id) || identityText(p)).filter(Boolean)
      : [],
  };
}

/** Rename a group and/or change its description (`PUT /groups/{id}`). */
export async function updateWhapiGroupInfo(
  channelToken: string,
  groupId: string,
  patch: { subject?: string; description?: string }
): Promise<void> {
  const encoded = encodeURIComponent(groupId).replace(/%40/g, "@");
  const body: Record<string, unknown> = {};
  if (patch.subject !== undefined) body.subject = patch.subject;
  if (patch.description !== undefined) body.description = patch.description;
  await writeWhapiJson(`/groups/${encoded}`, channelToken, { method: "PUT", body });
}

/** Add participants (`POST /groups/{id}/participants`). */
export async function addWhapiGroupParticipants(
  channelToken: string,
  groupId: string,
  participants: string[]
): Promise<any> {
  const encoded = encodeURIComponent(groupId).replace(/%40/g, "@");
  return writeWhapiJson(`/groups/${encoded}/participants`, channelToken, {
    method: "POST",
    body: { participants },
  });
}

/** Remove participants (`DELETE /groups/{id}/participants`). */
export async function removeWhapiGroupParticipants(
  channelToken: string,
  groupId: string,
  participants: string[]
): Promise<any> {
  const encoded = encodeURIComponent(groupId).replace(/%40/g, "@");
  return writeWhapiJson(`/groups/${encoded}/participants`, channelToken, {
    method: "DELETE",
    body: { participants },
  });
}

/** Promote (PATCH) or demote (DELETE) participants to/from admin. */
export async function setWhapiGroupAdmin(
  channelToken: string,
  groupId: string,
  participants: string[],
  promote: boolean
): Promise<any> {
  const encoded = encodeURIComponent(groupId).replace(/%40/g, "@");
  return writeWhapiJson(`/groups/${encoded}/admins`, channelToken, {
    method: promote ? "PATCH" : "DELETE",
    body: { participants },
  });
}

/** Leave a group (`DELETE /groups/{id}`). */
export async function leaveWhapiGroup(
  channelToken: string,
  groupId: string
): Promise<void> {
  const encoded = encodeURIComponent(groupId).replace(/%40/g, "@");
  await writeWhapiJson(`/groups/${encoded}`, channelToken, { method: "DELETE" });
}

/** Fetch the group's invite code (`GET /groups/{id}/invite`). */
export async function getWhapiGroupInvite(
  channelToken: string,
  groupId: string
): Promise<{ inviteCode: string | null; link: string | null }> {
  const encoded = encodeURIComponent(groupId).replace(/%40/g, "@");
  const data = await readWhapiJson(`/groups/${encoded}/invite`, channelToken);
  const inviteCode = profileText(data?.invite_code) || profileText(data?.code);
  return {
    inviteCode,
    link: inviteCode ? `https://chat.whatsapp.com/${inviteCode}` : null,
  };
}


/**
 * Fetch a contact's public profile (`GET /contacts/{id}/profile`).
 *
 * This endpoint is metered and can answer 402 when the WHAPI trial quota is
 * exhausted, 404 for unknown contacts (or contacts whose profile is hidden by
 * WhatsApp privacy settings), or 429 while rate limited. The inbox treats the
 * profile as decoration, so every failure degrades to `null` — a chat list must
 * never fail because an avatar could not be fetched. The status is surfaced so
 * callers can distinguish privacy (404) from a real quota/rate problem.
 */
export async function getWhapiContactProfile(
  channelToken: string,
  contactId: string
): Promise<WhapiContactProfileResult> {
  const encoded = encodeURIComponent(contactId).replace(/%40/g, "@");
  try {
    const data = await readWhapiJson(`/contacts/${encoded}/profile`, channelToken);
    if (!data || typeof data !== "object") {
      console.warn(`[Profile] GET /contacts/${contactId}/profile returned an empty response`);
      return { profile: null, status: null, error: "Empty response", empty: true };
    }
    const profile: WhapiContactProfile = {
      name:
        profileText(data.push_name) ||
        profileText(data.pushname) ||
        profileText(data.name) ||
        profileText(data.verified_name),
      about: profileText(data.about),
      profilePicUrl:
        profileText(data.icon_full) ||
        profileText(data.icon) ||
        profileText(data.pic_full) ||
        profileText(data.pic),
    };
    const empty = !profile.name && !profile.about && !profile.profilePicUrl;
    if (empty) {
      console.warn(`[Profile] GET /contacts/${contactId}/profile returned no profile fields`);
      return { profile: null, status: null, error: null, empty: true };
    }
    return { profile, status: null, error: null, empty: false };
  } catch (error: any) {
    const status = typeof error?.status === "number" ? error.status : null;
    const message = typeof error?.message === "string" ? error.message : null;
    console.warn(
      `[Profile] GET /contacts/${contactId}/profile failed (${status ?? "transport error"}): ${
        message ?? ""
      }`
    );
    return { profile: null, status, error: message, empty: false };
  }
}

/** Message history for one chat, newest first (WHAPI default ordering). */
export async function listWhapiChatMessages(
  channelToken: string,
  chatId: string,
  options: { count?: number; offset?: number; timeFrom?: number; timeTo?: number } = {}
): Promise<{ messages: any[]; total: number }> {
  const count = Math.min(Math.max(options.count ?? 100, 1), 500);
  const offset = Math.max(options.offset ?? 0, 0);
  const params = new URLSearchParams({ count: String(count), offset: String(offset) });
  // time_from is what keeps the sync moving forward instead of re-walking the
  // same old cached page on every run.
  if (Number.isFinite(options.timeFrom) && (options.timeFrom as number) > 0) {
    params.set("time_from", String(Math.floor(options.timeFrom as number)));
  }
  if (Number.isFinite(options.timeTo) && (options.timeTo as number) > 0) {
    params.set("time_to", String(Math.floor(options.timeTo as number)));
  }

  // Keep "@" readable in the path; WHAPI accepts both forms.
  const encodedChatId = encodeURIComponent(chatId).replace(/%40/g, "@");
  const data = await readWhapiJson(
    `/messages/list/${encodedChatId}?${params.toString()}`,
    channelToken
  );
  return {
    messages: Array.isArray(data?.messages) ? data.messages : [],
    // WHAPI reports the total number of messages in the chat (not just the
    // requested page) — the sync uses this to page by offset to the beginning.
    total: Number(data?.total) || 0,
  };
}

/**
 * Fetch a stored media file. Returns the raw upstream response so the caller can
 * stream the body and forward the content type.
 */
export async function fetchWhapiMedia(
  channelToken: string,
  mediaId: string
): Promise<Response> {
  return fetch(`${WHAPI_GATE_URL}/media/${encodeURIComponent(mediaId)}`, {
    headers: { Authorization: channelAuthHeader(channelToken) },
  });
}

// WHAPI Configuration
export async function getWhapiConfig() {
  const partnerToken = process.env.WHAPI_PARTNER_TOKEN || 
    (await storage.getSetting("whapi_partner_token"))?.value || "";
  const baseUrl = process.env.WHAPI_BASE || 
    (await storage.getSetting("whapi_base_url"))?.value || 
    "https://manager.whapi.cloud";
  const projectId = process.env.WHAPI_PROJECT_ID ||
    (await storage.getSetting("whapi_project_id"))?.value ||
    DEFAULT_WHAPI_PROJECT_ID;
  
  return { partnerToken, baseUrl, projectId };
}

// Test WHAPI connection
export async function testWhapiConnection(): Promise<{ success: boolean; message: string }> {
  try {
    const { partnerToken, baseUrl } = await getWhapiConfig();
    
    if (!partnerToken) {
      return { success: false, message: "WHAPI Partner Token not configured" };
    }

    // Validate token format (should start with "Bearer ")
    if (!partnerToken.startsWith("Bearer ")) {
      return { 
        success: false, 
        message: "Invalid token format. Token should start with 'Bearer '" 
      };
    }

    // Token is configured and has correct format
    return { 
      success: true, 
      message: "API token configured successfully. Connection will be verified when creating channels." 
    };
  } catch (error: any) {
    return { success: false, message: `Connection test failed: ${error.message}` };
  }
}

// Create a new WHAPI channel
export async function createWhapiChannel(channelName: string, phone: string) {
  const { partnerToken, baseUrl, projectId } = await getWhapiConfig();
  
  console.log("Creating WHAPI channel with projectId:", projectId);
  
  // Use PUT method as per WHAPI Partner API spec
  const response = await fetch(`${baseUrl}/channels`, {
    method: "PUT",
    headers: {
      "Authorization": partnerToken, // Token already includes "Bearer "
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ 
      name: channelName, 
      phone: phone,
      projectId: projectId  // WHAPI expects camelCase "projectId"
    }),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Failed to create WHAPI channel: ${error}`);
  }

  // Response includes: { id, token, phone, status, etc. }
  return await response.json();
}

// Get channel details from WHAPI
export async function getWhapiChannel(whapiChannelId: string) {
  const { partnerToken, baseUrl } = await getWhapiConfig();
  
  const response = await fetch(`${baseUrl}/channels/${whapiChannelId}`, {
    headers: {
      "Authorization": partnerToken,
      "Accept": "application/json",
    },
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Failed to get WHAPI channel: ${error}`);
  }

  return await response.json();
}

// Get QR code for channel authentication
// Uses channel token (not partner token) via gate.whapi.cloud
export async function getChannelQRCode(channelToken: string) {
  // Ensure token has Bearer prefix (add if missing)
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  
  const response = await fetch("https://gate.whapi.cloud/users/login?wakeup=true", {
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
    },
  });

  // 409 means channel is already authenticated
  if (response.status === 409) {
    return { 
      httpStatus: 409, 
      alreadyAuthenticated: true,
      message: "Channel already authenticated" 
    };
  }

  // 406/422 means QR expired or other error
  if (response.status === 406 || response.status === 422) {
    const errorData = await response.json().catch(() => ({}));
    return {
      httpStatus: response.status,
      error: true,
      message: errorData.error?.message || "QR code expired or invalid"
    };
  }

  // Any other non-OK status
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(errorText || `Failed to get QR code (status ${response.status})`);
  }

  // 200 response: { base64, expire, status }
  const data = await response.json();
  return { 
    httpStatus: 200,
    ...data 
  };
}

// Get channel health from WHAPI Gate API
export async function getChannelHealth(channelToken: string) {
  // Ensure token has Bearer prefix (add if missing)
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  
  const response = await fetch("https://gate.whapi.cloud/health?wakeup=true&channel_type=web", {
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(errorText || `Failed to get channel health (status ${response.status})`);
  }

  // Response: { status: { code: 4, text: "AUTH" }, ... } or { status: { code: 3, text: "QR" }, ... }
  return await response.json();
}

// Get channel status from WHAPI Gate API
// Uses channel token (not partner token) via gate.whapi.cloud
export async function getChannelStatus(whapiChannelId: string, channelToken: string) {
  // Ensure token has Bearer prefix (add if missing)
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  
  const response = await fetch(`https://gate.whapi.cloud/channels/${whapiChannelId}`, {
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(errorText || `Failed to get channel status (status ${response.status})`);
  }

  // Response: { activeTill, apiUrl, creationTS, status, etc. }
  return await response.json();
}

// Logout channel from WhatsApp
// Uses channel token (not partner token) via gate.whapi.cloud
export async function logoutChannel(channelToken: string) {
  // Ensure token has Bearer prefix (add if missing)
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  
  const response = await fetch("https://gate.whapi.cloud/users/logout", {
    method: "POST",
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(errorText || `Failed to logout channel (status ${response.status})`);
  }

  // Response: { status: "OK" } or error
  return await response.json();
}

// Extend channel days
export async function extendWhapiChannel(whapiChannelId: string, days: number, comment: string = "Auto top-up") {
  const { partnerToken, baseUrl } = await getWhapiConfig();
  
  const response = await fetch(`${baseUrl}/channels/${whapiChannelId}/extend`, {
    method: "POST",
    headers: {
      "Authorization": partnerToken,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ days, comment }),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Failed to extend channel: ${error}`);
  }

  return await response.json();
}

// Send a message via WHAPI (uses gate.whapi.cloud with channel token)
export async function sendWhapiMessage(channelToken: string, payload: {
  to: string;
  body: string;
  header?: string;
  footer?: string;
  buttons?: string[];
}) {
  // Ensure token has Bearer prefix (add if missing)
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  
  const response = await fetch("https://gate.whapi.cloud/messages/text", {
    method: "POST",
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Failed to send message: ${error}`);
  }

  return await response.json();
}

// Delete channel (uses Partner API)
export async function deleteWhapiChannel(whapiChannelId: string) {
  const { partnerToken, baseUrl } = await getWhapiConfig();
  
  const response = await fetch(`${baseUrl}/channels/${whapiChannelId}`, {
    method: "DELETE",
    headers: {
      "Authorization": partnerToken,
      "Accept": "application/json",
    },
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Failed to delete channel: ${error}`);
  }

  return { success: true };
}

// Send interactive message with buttons (uses Gate API with channel token)
export async function sendInteractiveMessage(channelToken: string, payload: {
  to: string;
  header?: { text: string };
  body: { text: string };
  footer?: { text: string };
  action?: {
    buttons?: Array<{ type: string; title: string; id: string; phone_number?: string; url?: string; copy_code?: string }>;
    list?: {
      sections: Array<{
        title: string;
        rows: Array<{ id: string; title: string; description?: string }>;
      }>;
      label: string;
    };
  };
  type: string;
  media?: string;
  no_encode?: boolean;
}) {
  if (!channelToken) {
    throw new Error("Channel token is required but was not found. Please ensure the channel has a valid token.");
  }

  // Ensure token has Bearer prefix (add if missing)
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  
  console.log(`[WHAPI SEND] Sending interactive message to ${payload.to}`);
  console.log(`[WHAPI SEND] Payload type: ${payload.type}`);
  if (payload.action?.buttons) {
    console.log(`[WHAPI SEND] Buttons being sent:`, JSON.stringify(payload.action.buttons, null, 2));
  }
  
  const response = await fetch("https://gate.whapi.cloud/messages/interactive", {
    method: "POST",
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    let errorData: any = {};
    try {
      errorData = JSON.parse(errorText);
    } catch {
      errorData = { rawError: errorText };
    }
    
    console.error(`[WHAPI] sendInteractiveMessage failed:`, {
      status: response.status,
      statusText: response.statusText,
      errorText: errorText.substring(0, 1000),
      errorData: JSON.stringify(errorData),
      payloadSent: JSON.stringify(payload, null, 2).substring(0, 500)
    });
    
    // Properly extract error message - handle nested objects
    let errorMessage = `WHAPI send failed (status ${response.status})`;
    if (errorData?.error?.message && typeof errorData.error.message === 'string') {
      errorMessage = errorData.error.message;
    } else if (errorData?.error && typeof errorData.error === 'string') {
      errorMessage = errorData.error;
    } else if (errorData?.error && typeof errorData.error === 'object') {
      // Stringify object errors to avoid [object Object]
      errorMessage = JSON.stringify(errorData.error);
    } else if (errorData?.message && typeof errorData.message === 'string') {
      errorMessage = errorData.message;
    } else if (errorData?.rawError && typeof errorData.rawError === 'string') {
      errorMessage = errorData.rawError;
    }
    throw new Error(errorMessage);
  }

  // Response should include message ID and other details
  return await response.json();
}

// Send carousel message (uses Gate API with channel token)
export async function sendCarouselMessage(channelToken: string, payload: {
  to: string;
  body: { text: string };
  cards: Array<{
    id: string;
    media: { media: string };
    text: string;
    buttons: Array<{ type: string; title: string; id: string; url?: string }>;
  }>;
}) {
  // Ensure token has Bearer prefix (add if missing)
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  
  const response = await fetch("https://gate.whapi.cloud/messages/carousel", {
    method: "POST",
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    let errorData: any = {};
    try {
      errorData = JSON.parse(errorText);
    } catch {
      errorData = { rawError: errorText };
    }
    
    console.error(`[WHAPI] sendCarouselMessage failed:`, {
      status: response.status,
      errorText: errorText.substring(0, 500),
      errorData,
    });
    
    const errorMessage = errorData?.error || errorData?.message || errorData?.rawError || `WHAPI carousel send failed (status ${response.status})`;
    throw new Error(errorMessage || "Unknown WHAPI carousel error");
  }

  // Response should include message ID and other details
  return await response.json();
}

// Send simple text message (uses Gate API with channel token)
export async function sendTextMessage(channelToken: string, payload: {
  to: string;
  body: string;
  edit?: string;
}) {
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  
  const response = await fetch("https://gate.whapi.cloud/messages/text", {
    method: "POST",
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    let errorData: any = {};
    try {
      errorData = JSON.parse(errorText);
    } catch {
      errorData = { rawError: errorText };
    }
    
    console.error(`[WHAPI] sendTextMessage failed:`, {
      status: response.status,
      errorText: errorText.substring(0, 500),
      errorData,
    });
    
    const errorMessage = errorData?.error || errorData?.message || errorData?.rawError || `WHAPI text send failed (status ${response.status})`;
    throw new Error(errorMessage || "Unknown WHAPI text error");
  }

  return await response.json();
}

// Send media message (image/video/audio/document) (uses Gate API with channel token)
export async function sendMediaMessage(channelToken: string, payload: {
  to: string;
  media: string;
  caption?: string;
  mediaType?: string;
  /** Message ID of the media message to edit in place (caption only). */
  edit?: string;
}) {
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  
  // Map media types to WHAPI types (lowercase for API)
  const mediaTypeMap: Record<string, string> = {
    'Image': 'image',
    'Video': 'video',
    'Audio': 'audio',
    'Document': 'document',
    'Voice': 'voice',
    'GIF': 'gif',
    'Sticker': 'sticker',
  };
  
  const whapiMediaType = mediaTypeMap[payload.mediaType || 'Document'] || 'document';
  
  console.log(`Sending ${whapiMediaType} message with payload:`, JSON.stringify(payload, null, 2));
  
  // Use the same endpoint pattern as buildAndSendNodeMessage (which works)
  const mediaPayload: any = {
    to: payload.to,
    media: payload.media,
  };
  
  if (payload.caption) {
    mediaPayload.caption = payload.caption;
  }
  if (payload.edit) {
    mediaPayload.edit = payload.edit;
  }
  
  const response = await fetch(`https://gate.whapi.cloud/messages/${whapiMediaType}`, {
    method: "POST",
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(mediaPayload),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    let errorData: any = {};
    try {
      errorData = JSON.parse(errorText);
    } catch {
      errorData = { rawError: errorText };
    }
    
    console.error(`[WHAPI] sendMediaMessage failed:`, {
      status: response.status,
      mediaType: whapiMediaType,
      errorText: errorText.substring(0, 500),
      errorData,
    });
    
    const errorMessage = errorData?.error || errorData?.message || errorData?.rawError || `WHAPI media send failed (status ${response.status})`;
    throw new Error(errorMessage || "Unknown WHAPI media error");
  }

  return await response.json();
}

// Send location message (uses Gate API with channel token)
export async function sendLocationMessage(channelToken: string, payload: {
  to: string;
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
}) {
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  
  const response = await fetch("https://gate.whapi.cloud/messages/location", {
    method: "POST",
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    let errorData: any = {};
    try {
      errorData = JSON.parse(errorText);
    } catch {
      errorData = { rawError: errorText };
    }
    
    console.error(`[WHAPI] sendLocationMessage failed:`, {
      status: response.status,
      errorText: errorText.substring(0, 500),
      errorData,
    });
    
    const errorMessage = errorData?.error || errorData?.message || errorData?.rawError || `WHAPI location send failed (status ${response.status})`;
    throw new Error(errorMessage || "Unknown WHAPI location error");
  }

  return await response.json();
}

// Send a poll message (POST /messages/poll).
export async function sendPollMessage(channelToken: string, payload: {
  to: string;
  title: string;
  options: string[];
  count?: number;
}) {
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;

  const response = await fetch("https://gate.whapi.cloud/messages/poll", {
    method: "POST",
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    let errorData: any = {};
    try {
      errorData = JSON.parse(errorText);
    } catch {
      errorData = { rawError: errorText };
    }

    console.error(`[WHAPI] sendPollMessage failed:`, {
      status: response.status,
      errorText: errorText.substring(0, 500),
      errorData,
    });

    const errorMessage = errorData?.error || errorData?.message || errorData?.rawError || `WHAPI poll send failed (status ${response.status})`;
    throw new Error(errorMessage || "Unknown WHAPI poll error");
  }

  return await response.json();
}

// Send a calendar event invitation (POST /messages/event).
export async function sendEventMessage(channelToken: string, payload: {
  to: string;
  title: string;
  description?: string;
  startTime: number;
  endTime?: number;
  degreesLatitude?: number;
  degreesLongitude?: number;
  locationName?: string;
  locationAddress?: string;
  /** Message ID of the event to edit in place (instead of sending a new one). */
  edit?: string;
}) {
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;

  const response = await fetch("https://gate.whapi.cloud/messages/event", {
    method: "POST",
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    let errorData: any = {};
    try {
      errorData = JSON.parse(errorText);
    } catch {
      errorData = { rawError: errorText };
    }

    console.error(`[WHAPI] sendEventMessage failed:`, {
      status: response.status,
      errorText: errorText.substring(0, 500),
      errorData,
    });

    const errorMessage = errorData?.error || errorData?.message || errorData?.rawError || `WHAPI event send failed (status ${response.status})`;
    throw new Error(errorMessage || "Unknown WHAPI event error");
  }

  return await response.json();
}

// Build a vCard 3.0 block for POST /messages/contact. WhatsApp shows the name
// and the number from TEL; `waid` (digits only) makes the card tappable.
export function buildVcard(name: string, phone: string): string {
  const safeName = name.replace(/[\r\n]+/g, " ").trim();
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, "");
  const display = trimmed.startsWith("+") ? trimmed : digits ? `+${digits}` : trimmed;
  return [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `N:;${safeName};;;`,
    `FN:${safeName}`,
    `TEL;type=CELL;type=VOICE;waid=${digits}:${display}`,
    "END:VCARD",
  ].join("\n");
}

// Send a contact card (POST /messages/contact). WhatsApp renders the vCard.
export async function sendContactMessage(channelToken: string, payload: {
  to: string;
  name: string;
  vcard: string;
}) {
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;

  const response = await fetch("https://gate.whapi.cloud/messages/contact", {
    method: "POST",
    headers: {
      "Authorization": authToken,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    let errorData: any = {};
    try {
      errorData = JSON.parse(errorText);
    } catch {
      errorData = { rawError: errorText };
    }

    console.error(`[WHAPI] sendContactMessage failed:`, {
      status: response.status,
      errorText: errorText.substring(0, 500),
      errorData,
    });

    const errorMessage = errorData?.error || errorData?.message || errorData?.rawError || `WHAPI contact send failed (status ${response.status})`;
    throw new Error(errorMessage || "Unknown WHAPI contact error");
  }

  return await response.json();
}

// Build and send interactive message based on workflow node type
export async function buildAndSendNodeMessage(channel: any, phone: string, nodeType: string, config: any) {
  const channelToken = channel.whapiChannelToken;

  // Build payload based on node type
  let payload: any = {
    to: phone,
  };

  // Quick Reply Buttons
  if (nodeType === 'quickReply') {
    if (config.headerText) payload.header = { text: config.headerText };
    payload.body = { text: config.bodyText || 'No message' };
    if (config.footerText) payload.footer = { text: config.footerText };
    
    const buttons = (config.buttons || [])
      .filter((btn: any) => btn.title && btn.id)
      .map((btn: any) => ({
        type: 'quick_reply',
        title: btn.title,
        id: btn.id,
      }));
    
    payload.action = { buttons };
    payload.type = 'button';
  }

  // Quick Reply with Image
  else if (nodeType === 'quickReplyImage') {
    payload.body = { text: config.bodyText || 'No message' };
    if (config.footerText) payload.footer = { text: config.footerText };
    
    const buttons = (config.buttons || [])
      .filter((btn: any) => btn.title && btn.id)
      .map((btn: any) => ({
        type: 'quick_reply',
        title: btn.title,
        id: btn.id,
      }));
    
    payload.action = { buttons };
    payload.type = 'button';
    payload.media = config.mediaUrl;
  }

  // Quick Reply with Video
  else if (nodeType === 'quickReplyVideo') {
    payload.body = { text: config.bodyText || 'No message' };
    if (config.footerText) payload.footer = { text: config.footerText };
    
    const buttons = (config.buttons || [])
      .filter((btn: any) => btn.title && btn.id)
      .map((btn: any) => ({
        type: 'quick_reply',
        title: btn.title,
        id: btn.id,
      }));
    
    payload.action = { buttons };
    payload.type = 'button';
    payload.media = config.mediaUrl;
    payload.no_encode = true;
  }

  // List Message
  else if (nodeType === 'listMessage') {
    if (config.headerText) payload.header = { text: config.headerText };
    payload.body = { text: config.bodyText || 'No message' };
    if (config.footerText) payload.footer = { text: config.footerText };
    
    const sections = (config.sections || []).map((section: any) => ({
      title: section.title || 'Options',
      rows: (section.rows || [])
        .filter((row: any) => row.title && row.id)
        .map((row: any) => ({
          id: row.id,
          title: row.title,
          description: row.description || '',
        })),
    }));
    
    payload.action = {
      list: {
        sections,
        label: config.buttonLabel || 'Choose option',
      },
    };
    payload.type = 'list';
  }

  // Merged Buttons (Call + URL + Copy mixed)
  else if (nodeType === 'buttons') {
    if (config.headerText) payload.header = { text: config.headerText };
    payload.body = { text: config.bodyText || 'No message' };
    if (config.footerText) payload.footer = { text: config.footerText };
    
    const buttons = (config.buttons || [])
      .filter((btn: any) => btn.title && btn.id)
      .map((btn: any) => {
        if (btn.kind === 'phone_number') {
          return {
            type: 'call',
            title: btn.title,
            id: btn.id,
            phone_number: btn.value,
          };
        } else if (btn.kind === 'url') {
          return {
            type: 'url',
            title: btn.title,
            id: btn.id,
            url: btn.value,
          };
        }
        return null;
      })
      .filter(Boolean);
    
    payload.action = { buttons };
    payload.type = 'button';
  }

  // End Node: message.text
  else if (nodeType === 'message.text') {
    // Send simple text message via WHAPI Gate API
    const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
    return await fetch("https://gate.whapi.cloud/messages/text", {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': authToken,
      },
      body: JSON.stringify({
        to: phone,
        body: config.text || 'Thank you!',
      }),
    }).then(res => res.json());
  }

  // End Node: message.media
  else if (nodeType === 'message.media') {
    // Send media message via WHAPI Gate API
    // API expects: POST /messages/{mediaType} (e.g., /messages/document, /messages/image)
    const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
    const mediaType = config.mediaType || 'image'; // image, video, gif, audio, voice, document, sticker
    
    const mediaPayload: any = {
      to: phone,
      media: config.mediaUrl, // Direct URL to media file
    };
    
    if (config.caption) {
      mediaPayload.caption = config.caption;
    }
    
    return await fetch(`https://gate.whapi.cloud/messages/${mediaType}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': authToken,
      },
      body: JSON.stringify(mediaPayload),
    }).then(res => res.json());
  }

  // End Node: message.location
  else if (nodeType === 'message.location') {
    // Send location message via WHAPI Gate API
    // API expects flat payload with latitude/longitude at root level
    const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
    
    const locationPayload: any = {
      to: phone,
      latitude: parseFloat(config.latitude || '0'),
      longitude: parseFloat(config.longitude || '0'),
    };
    
    // Optional fields - only include if provided
    if (config.name) locationPayload.name = config.name;
    if (config.address) locationPayload.address = config.address;
    
    return await fetch("https://gate.whapi.cloud/messages/location", {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': authToken,
      },
      body: JSON.stringify(locationPayload),
    }).then(res => res.json());
  }

  // Carousel
  else if (nodeType === 'carousel') {
    return await sendCarouselMessage(channelToken, {
      to: phone,
      body: { text: config.bodyText || 'Check out our offerings!' },
      cards: (config.cards || []).map((card: any) => ({
        id: card.id,
        media: { media: card.media },
        text: card.text,
        buttons: (card.buttons || []).map((btn: any) => {
          if (btn.type === 'url') {
            return {
              type: 'url',
              title: btn.title,
              id: btn.id,
              url: btn.url,
            };
          } else {
            return {
              type: 'quick_reply',
              title: btn.title,
              id: btn.id,
            };
          }
        }),
      })),
    });
  }

  else {
    throw new Error(`Unsupported node type: ${nodeType}`);
  }

  // Send the message using WHAPI
  return await sendInteractiveMessage(channelToken, payload);
}

// ============================================================================
// LABEL MANAGEMENT API FUNCTIONS
// ============================================================================

export interface WhapiLabel {
  id: string;
  name: string;
  color?: string;
}

// Get all labels from WhatsApp account
export async function getLabels(channelToken: string): Promise<WhapiLabel[]> {
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  
  try {
    const response = await fetch("https://gate.whapi.cloud/labels", {
      method: "GET",
      headers: {
        "Authorization": authToken,
        "Accept": "application/json",
      },
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      console.error(`[WHAPI Labels] Failed to get labels:`, errorText);
      return [];
    }

    const data = await response.json();
    return data.labels || data || [];
  } catch (error: any) {
    console.error(`[WHAPI Labels] Error getting labels:`, error.message);
    return [];
  }
}

// Create a new label with specific ID
export async function createLabel(
  channelToken: string, 
  name: string, 
  color: string, 
  labelId: string,
  logContext?: { userId: number; channelId?: number; labelType?: string }
): Promise<WhapiLabel | null> {
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  const endpoint = "https://gate.whapi.cloud/labels";
  
  // WHAPI requires ID to match pattern ^([\d]{1,2})?$ (1-2 digit number)
  const payload: any = { endpoint, method: "POST", id: labelId, name, color };
  let responseData: any = null;
  let responseText = "";

  try {
    console.log(`[WHAPI Labels] Creating label with payload:`, JSON.stringify(payload));

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Authorization": authToken,
        "Accept": "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    responseText = await response.text();
    console.log(`[WHAPI Labels] Create response status: ${response.status}, body: ${responseText}`);

    if (!response.ok) {
      console.error(`[WHAPI Labels] Failed to create label "${name}" with ID ${labelId}`);
      
      // Log to database if context provided (fire-and-forget, never block)
      if (logContext) {
        try {
          await storage.createLabelLog({
            userId: logContext.userId,
            channelId: logContext.channelId,
            operation: "create",
            labelType: logContext.labelType,
            labelId: labelId,
            labelName: name,
            status: "error",
            requestPayload: payload,
            responseData: { status: response.status, body: responseText },
            errorMessage: responseText,
          });
        } catch (logErr: any) {
          console.error(`[WHAPI Labels] Failed to log create error:`, logErr.message);
        }
      }
      return null;
    }

    try {
      responseData = JSON.parse(responseText);
      console.log(`[WHAPI Labels] Label created successfully:`, JSON.stringify(responseData));
    } catch {
      // If response is not JSON but status is OK, return a mock object with the ID we sent
      responseData = { id: labelId, name, color };
    }
    
    // Log success to database if context provided (fire-and-forget, never block)
    if (logContext) {
      try {
        await storage.createLabelLog({
          userId: logContext.userId,
          channelId: logContext.channelId,
          operation: "create",
          labelType: logContext.labelType,
          labelId: labelId,
          labelName: name,
          status: "success",
          requestPayload: payload,
          responseData: responseData,
        });
      } catch (logErr: any) {
        console.error(`[WHAPI Labels] Failed to log create success:`, logErr.message);
      }
    }
    
    return responseData;
  } catch (error: any) {
    console.error(`[WHAPI Labels] Error creating label:`, error.message);
    
    // Log error to database if context provided (fire-and-forget, never block)
    if (logContext) {
      try {
        await storage.createLabelLog({
          userId: logContext.userId,
          channelId: logContext.channelId,
          operation: "create",
          labelType: logContext.labelType,
          labelId: labelId,
          labelName: name,
          status: "error",
          requestPayload: payload,
          errorMessage: error.message,
        });
      } catch (logErr: any) {
        console.error(`[WHAPI Labels] Failed to log create error:`, logErr.message);
      }
    }
    return null;
  }
}

// Find the next available label ID that doesn't conflict with existing labels
// WHAPI allows IDs from 1-99 (1-2 digit numbers)
function findNextAvailableLabelId(existingLabels: WhapiLabel[]): string {
  const existingIds = new Set(existingLabels.map(l => parseInt(l.id, 10)).filter(n => !isNaN(n)));
  // Find any available ID from 1-99
  for (let id = 1; id <= 99; id++) {
    if (!existingIds.has(id)) {
      return String(id);
    }
  }
  // Fallback (should never happen - 99 labels is a lot)
  return String(99);
}

// Assign a label to a chat (fire-and-forget for performance)
export async function assignLabelToChat(
  channelToken: string, 
  labelId: string, 
  chatId: string,
  logContext?: { userId: number; channelId?: number; labelType?: string; labelName?: string }
): Promise<boolean> {
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  const endpoint = `https://gate.whapi.cloud/labels/${labelId}/${chatId}`;
  const requestPayload = { endpoint, method: "POST", labelId, chatId };
  
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Authorization": authToken,
        "Accept": "application/json",
      },
    });

    const responseText = await response.text().catch(() => "");
    let responseData: any = { status: response.status, body: responseText };
    try {
      responseData = { status: response.status, body: JSON.parse(responseText) };
    } catch {}

    if (!response.ok) {
      console.error(`[WHAPI Labels] Failed to assign label ${labelId} to chat ${chatId}:`, responseText);
      
      // Log error to database if context provided (fire-and-forget, never block)
      if (logContext) {
        try {
          await storage.createLabelLog({
            userId: logContext.userId,
            channelId: logContext.channelId,
            operation: "assign",
            labelType: logContext.labelType,
            labelId: labelId,
            labelName: logContext.labelName,
            chatId: chatId,
            status: "error",
            requestPayload,
            responseData,
            errorMessage: responseText,
          });
        } catch (logErr: any) {
          console.error(`[WHAPI Labels] Failed to log assign error:`, logErr.message);
        }
      }
      return false;
    }

    console.log(`[WHAPI Labels] Successfully assigned label ${labelId} to chat ${chatId}`);
    
    // Log success to database if context provided (fire-and-forget, never block)
    if (logContext) {
      try {
        await storage.createLabelLog({
          userId: logContext.userId,
          channelId: logContext.channelId,
          operation: "assign",
          labelType: logContext.labelType,
          labelId: labelId,
          labelName: logContext.labelName,
          chatId: chatId,
          status: "success",
          requestPayload,
          responseData,
        });
      } catch (logErr: any) {
        console.error(`[WHAPI Labels] Failed to log assign success:`, logErr.message);
      }
    }
    return true;
  } catch (error: any) {
    console.error(`[WHAPI Labels] Error assigning label:`, error.message);
    
    // Log error to database if context provided (fire-and-forget, never block)
    if (logContext) {
      try {
        await storage.createLabelLog({
          userId: logContext.userId,
          channelId: logContext.channelId,
          operation: "assign",
          labelType: logContext.labelType,
          labelId: labelId,
          labelName: logContext.labelName,
          chatId: chatId,
          status: "error",
          requestPayload,
          responseData: { error: error.message },
          errorMessage: error.message,
        });
      } catch (logErr: any) {
        console.error(`[WHAPI Labels] Failed to log assign error:`, logErr.message);
      }
    }
    return false;
  }
}

// Remove a label from a chat (fire-and-forget for performance)
export async function removeLabelFromChat(
  channelToken: string, 
  labelId: string, 
  chatId: string,
  logContext?: { userId: number; channelId?: number; labelType?: string; labelName?: string }
): Promise<boolean> {
  const authToken = channelToken.startsWith("Bearer ") ? channelToken : `Bearer ${channelToken}`;
  const endpoint = `https://gate.whapi.cloud/labels/${labelId}/${chatId}`;
  const requestPayload = { endpoint, method: "DELETE", labelId, chatId };
  
  try {
    const response = await fetch(endpoint, {
      method: "DELETE",
      headers: {
        "Authorization": authToken,
        "Accept": "application/json",
      },
    });

    const responseText = await response.text().catch(() => "");
    let responseData: any = { status: response.status, body: responseText };
    try {
      responseData = { status: response.status, body: JSON.parse(responseText) };
    } catch {}

    if (!response.ok) {
      // Don't log error if label wasn't assigned (expected behavior)
      if (!responseText.includes("not found") && !responseText.includes("not assigned")) {
        console.error(`[WHAPI Labels] Failed to remove label ${labelId} from chat ${chatId}:`, responseText);
        
        // Log error to database if context provided (fire-and-forget, never block)
        if (logContext) {
          try {
            await storage.createLabelLog({
              userId: logContext.userId,
              channelId: logContext.channelId,
              operation: "remove",
              labelType: logContext.labelType,
              labelId: labelId,
              labelName: logContext.labelName,
              chatId: chatId,
              status: "error",
              requestPayload,
              responseData,
              errorMessage: responseText,
            });
          } catch (logErr: any) {
            console.error(`[WHAPI Labels] Failed to log remove error:`, logErr.message);
          }
        }
      }
      return false;
    }

    console.log(`[WHAPI Labels] Successfully removed label ${labelId} from chat ${chatId}`);
    
    // Log success to database if context provided (fire-and-forget, never block)
    if (logContext) {
      try {
        await storage.createLabelLog({
          userId: logContext.userId,
          channelId: logContext.channelId,
          operation: "remove",
          labelType: logContext.labelType,
          labelId: labelId,
          labelName: logContext.labelName,
          chatId: chatId,
          status: "success",
          requestPayload,
          responseData,
        });
      } catch (logErr: any) {
        console.error(`[WHAPI Labels] Failed to log remove success:`, logErr.message);
      }
    }
    return true;
  } catch (error: any) {
    console.error(`[WHAPI Labels] Error removing label:`, error.message);
    
    // Log error to database if context provided (fire-and-forget, never block)
    if (logContext) {
      try {
        await storage.createLabelLog({
          userId: logContext.userId,
          channelId: logContext.channelId,
          operation: "remove",
          labelType: logContext.labelType,
          labelId: labelId,
          labelName: logContext.labelName,
          chatId: chatId,
          status: "error",
          requestPayload,
          responseData: { error: error.message },
          errorMessage: error.message,
        });
      } catch (logErr: any) {
        console.error(`[WHAPI Labels] Failed to log remove error:`, logErr.message);
      }
    }
    return false;
  }
}

// Async label management helper - handles the swap logic without blocking
// This is the main function to call from webhook/message handlers
export function manageChatLabelAsync(
  channelToken: string,
  chatId: string,
  labelType: 'chatbot' | 'inquiry',
  chatbotLabelId: string | null,
  inquiryLabelId: string | null,
  logContext?: { userId: number; channelId?: number; chatbotLabelName?: string; inquiryLabelName?: string }
): void {
  // Fire and forget - don't await to avoid blocking the response
  Promise.resolve().then(async () => {
    try {
      const baseLogContext = logContext ? { userId: logContext.userId, channelId: logContext.channelId } : undefined;
      const chatbotLabelName = logContext?.chatbotLabelName || 'Chatbot';
      const inquiryLabelName = logContext?.inquiryLabelName || 'Inquiries';
      
      if (labelType === 'chatbot' && chatbotLabelId) {
        // Remove inquiry label if exists, then assign chatbot label
        if (inquiryLabelId) {
          await removeLabelFromChat(channelToken, inquiryLabelId, chatId, 
            baseLogContext ? { ...baseLogContext, labelType: 'inquiry', labelName: inquiryLabelName } : undefined);
        }
        await assignLabelToChat(channelToken, chatbotLabelId, chatId,
          baseLogContext ? { ...baseLogContext, labelType: 'chatbot', labelName: chatbotLabelName } : undefined);
      } else if (labelType === 'inquiry' && inquiryLabelId) {
        // Remove chatbot label if exists, then assign inquiry label
        if (chatbotLabelId) {
          await removeLabelFromChat(channelToken, chatbotLabelId, chatId,
            baseLogContext ? { ...baseLogContext, labelType: 'chatbot', labelName: chatbotLabelName } : undefined);
        }
        await assignLabelToChat(channelToken, inquiryLabelId, chatId,
          baseLogContext ? { ...baseLogContext, labelType: 'inquiry', labelName: inquiryLabelName } : undefined);
      }
    } catch (error: any) {
      console.error(`[WHAPI Labels] manageChatLabelAsync error:`, error.message);
    }
  });
}

// Initialize labels for a user's WhatsApp account
export async function initializeUserLabels(
  channelToken: string,
  chatbotLabelName: string = "Chatbot",
  inquiryLabelName: string = "Inquiries",
  logContext?: { userId: number; channelId?: number }
): Promise<{ chatbotLabelId: string | null; inquiryLabelId: string | null }> {
  console.log(`[WHAPI Labels] initializeUserLabels called with chatbot="${chatbotLabelName}", inquiry="${inquiryLabelName}"`);
  
  try {
    // Get existing labels
    console.log(`[WHAPI Labels] Fetching existing labels...`);
    const existingLabels = await getLabels(channelToken);
    console.log(`[WHAPI Labels] Found ${existingLabels.length} existing labels:`, existingLabels.map(l => ({ id: l.id, name: l.name })));
    
    let chatbotLabelId: string | null = null;
    let inquiryLabelId: string | null = null;

    // Find or create chatbot label
    const existingChatbotLabel = existingLabels.find(
      l => l.name.toLowerCase() === chatbotLabelName.toLowerCase()
    );
    if (existingChatbotLabel) {
      console.log(`[WHAPI Labels] Found existing chatbot label: ${existingChatbotLabel.id}`);
      chatbotLabelId = existingChatbotLabel.id;
    } else {
      // Find the next available ID that doesn't conflict with existing labels
      const nextId = findNextAvailableLabelId(existingLabels);
      console.log(`[WHAPI Labels] Creating new chatbot label "${chatbotLabelName}" with ID ${nextId} and color limegreen...`);
      // Valid WHAPI colors: salmon, lightskyblue, gold, plum, silver, mediumturquoise, violet, goldenrod, cornflowerblue, greenyellow, cyan, lightpink, mediumaquamarine, orangered, deepskyblue, limegreen, darkorange, lightsteelblue, mediumpurple, rebeccapurple
      const newLabel = await createLabel(channelToken, chatbotLabelName, "limegreen", nextId,
        logContext ? { ...logContext, labelType: 'chatbot' } : undefined);
      console.log(`[WHAPI Labels] Create chatbot label result:`, newLabel);
      if (newLabel) {
        chatbotLabelId = newLabel.id;
        // Add to existing labels to avoid ID conflict with inquiry label
        existingLabels.push(newLabel);
      }
    }

    // Find or create inquiry label
    const existingInquiryLabel = existingLabels.find(
      l => l.name.toLowerCase() === inquiryLabelName.toLowerCase()
    );
    if (existingInquiryLabel) {
      console.log(`[WHAPI Labels] Found existing inquiry label: ${existingInquiryLabel.id}`);
      inquiryLabelId = existingInquiryLabel.id;
    } else {
      // Find the next available ID (after chatbot label was potentially created)
      const nextId = findNextAvailableLabelId(existingLabels);
      console.log(`[WHAPI Labels] Creating new inquiry label "${inquiryLabelName}" with ID ${nextId} and color gold...`);
      const newLabel = await createLabel(channelToken, inquiryLabelName, "gold", nextId,
        logContext ? { ...logContext, labelType: 'inquiry' } : undefined);
      console.log(`[WHAPI Labels] Create inquiry label result:`, newLabel);
      if (newLabel) inquiryLabelId = newLabel.id;
    }

    console.log(`[WHAPI Labels] Final result - chatbotLabelId: ${chatbotLabelId}, inquiryLabelId: ${inquiryLabelId}`);
    
    // Log sync success after all operations complete (fire-and-forget, never block)
    if (logContext) {
      try {
        await storage.createLabelLog({
          userId: logContext.userId,
          channelId: logContext.channelId,
          operation: "sync",
          status: "success",
          requestPayload: { chatbotLabelName, inquiryLabelName },
          responseData: { chatbotLabelId, inquiryLabelId },
        });
      } catch (logErr: any) {
        console.error(`[WHAPI Labels] Failed to log sync success:`, logErr.message);
      }
    }
    
    return { chatbotLabelId, inquiryLabelId };
  } catch (error: any) {
    console.error(`[WHAPI Labels] Error initializing user labels:`, error.message);
    
    // Log sync error (fire-and-forget, never block)
    if (logContext) {
      try {
        await storage.createLabelLog({
          userId: logContext.userId,
          channelId: logContext.channelId,
          operation: "sync",
          status: "error",
          requestPayload: { chatbotLabelName, inquiryLabelName },
          errorMessage: error.message,
        });
      } catch (logErr: any) {
        console.error(`[WHAPI Labels] Failed to log sync error:`, logErr.message);
      }
    }
    
    return { chatbotLabelId: null, inquiryLabelId: null };
  }
}

/** A product from the channel's WhatsApp Business catalog. */
export interface WhapiProduct {
  id: string;
  name: string | null;
  description: string | null;
  price: number | null;
  currency: string | null;
  imageUrl: string | null;
  url: string | null;
  availability: string | null;
}

/** A collection in the channel's WhatsApp Business catalog. */
export interface WhapiCatalogCollection {
  id: string;
  name: string;
  status: string | null;
  products: WhapiProduct[];
}

/** WhatsApp Business profile details shown alongside the catalog. */
export interface WhapiBusinessInfo {
  name: string | null;
  description: string | null;
  address: string | null;
  email: string | null;
  websites: string[];
  profilePicUrl: string | null;
}

/** Result of a catalog fetch, including failure diagnostics. */
export interface WhapiCatalogResult {
  products: WhapiProduct[];
  collections: WhapiCatalogCollection[];
  business: WhapiBusinessInfo | null;
  /** HTTP status when the catalog listing failed (402 quota, 403/401 auth, 429 rate limit), or null. */
  status: number | null;
  /** Provider error text (for logs/diagnostics; never shown raw to users). */
  error: string | null;
  /** True when the provider answered 2xx but the catalog has no products or collections. */
  empty: boolean;
}

function productImageUrl(data: any): string | null {
  const images = Array.isArray(data?.images) ? data.images : [];
  for (const image of images) {
    const candidate =
      typeof image === "string"
        ? image
        : profileText(image?.link) || profileText(image?.url) || profileText(image?.src);
    if (candidate && /^https?:\/\//i.test(candidate)) return candidate;
  }
  const direct =
    profileText(data?.image_url) || profileText(data?.image) || profileText(data?.picture);
  return direct && /^https?:\/\//i.test(direct) ? direct : null;
}

export function normalizeWhapiProduct(data: any, fallbackId = ""): WhapiProduct | null {
  if (!data || typeof data !== "object") return null;
  const id = profileText(data.id) || profileText(data.product_retailer_id) || fallbackId;
  if (!id) return null;

  const rawPrice = data.price;
  const price =
    rawPrice === null || rawPrice === undefined || rawPrice === ""
      ? NaN
      : Number(rawPrice);

  return {
    id,
    name: profileText(data.name),
    description: profileText(data.description),
    price: Number.isFinite(price) ? price : null,
    currency: profileText(data.currency),
    imageUrl: productImageUrl(data),
    url: profileText(data.url),
    availability: profileText(data.availability),
  };
}

function normalizeWhapiCollection(entry: any): WhapiCatalogCollection | null {
  if (!entry || typeof entry !== "object") return null;
  const id = profileText(entry.id);
  if (!id) return null;
  const embedded = Array.isArray(entry.products) ? entry.products : [];
  const products = embedded
    .map((product: any) => normalizeWhapiProduct(product))
    .filter((product: WhapiProduct | null): product is WhapiProduct => product !== null);
  return {
    id,
    name: profileText(entry.name) || "Collection",
    status: profileText(entry.status),
    products,
  };
}

function normalizeWhapiBusiness(data: any): WhapiBusinessInfo | null {
  if (!data || typeof data !== "object") return null;
  const rawWebsites = Array.isArray(data.websites) ? data.websites : [];
  const websites = rawWebsites
    .map((site: any) =>
      typeof site === "string"
        ? site.trim()
        : profileText(site?.url) || profileText(site?.website)
    )
    .filter((site: string | null): site is string => Boolean(site))
    .slice(0, 5);
  const business: WhapiBusinessInfo = {
    name:
      profileText(data.name) ||
      profileText(data.business_name) ||
      profileText(data.profile_name),
    description: profileText(data.description) || profileText(data.about),
    address: profileText(data.address),
    email: profileText(data.email),
    websites,
    profilePicUrl:
      profileText(data.profile_pic) ||
      profileText(data.profile_pic_url) ||
      profileText(data.pic) ||
      profileText(data.picture) ||
      profileText(data.logo),
  };
  const hasInfo =
    business.name ||
    business.description ||
    business.address ||
    business.email ||
    business.websites.length > 0 ||
    business.profilePicUrl;
  return hasInfo ? business : null;
}

async function getWhapiCollectionProducts(
  channelToken: string,
  collectionId: string
): Promise<WhapiProduct[]> {
  try {
    const data = await readWhapiJson(
      `/business/collections/${encodeURIComponent(
        collectionId
      )}/products?products_count=30`,
      channelToken
    );
    const list = Array.isArray(data)
      ? data
      : Array.isArray(data?.products)
        ? data.products
        : [];
    return list
      .map((product: any) => normalizeWhapiProduct(product))
      .filter((product: WhapiProduct | null): product is WhapiProduct => product !== null);
  } catch (error: any) {
    const status = typeof error?.status === "number" ? error.status : null;
    console.warn(
      `[Catalog] GET /business/collections/${collectionId}/products failed (${
        status ?? "transport error"
      }): ${error?.message ?? ""}`
    );
    return [];
  }
}

/**
 * Fetch the channel's catalog (`GET /business/products`, `/business/collections`
 * and `/business`). All three endpoints are independent: a missing business
 * profile never blocks products, and collection items are backfilled from the
 * per-collection endpoint only when the list omits them.
 */
export async function getWhapiCatalog(
  channelToken: string
): Promise<WhapiCatalogResult> {
  const [productsRes, collectionsRes, businessRes] = await Promise.allSettled([
    readWhapiJson("/business/products?count=500", channelToken),
    readWhapiJson("/business/collections?count=500", channelToken),
    readWhapiJson("/business", channelToken),
  ]);

  const products: WhapiProduct[] = [];
  const productFailure = productsRes.status === "rejected" ? productsRes.reason : null;
  if (productsRes.status === "fulfilled") {
    const rawProducts = Array.isArray(productsRes.value)
      ? productsRes.value
      : Array.isArray(productsRes.value?.products)
        ? productsRes.value.products
        : [];
    const seen = new Set<string>();
    for (const entry of rawProducts) {
      const product = normalizeWhapiProduct(entry);
      if (product && !seen.has(product.id)) {
        seen.add(product.id);
        products.push(product);
      }
    }
  } else {
    const status =
      typeof productFailure?.status === "number" ? productFailure.status : null;
    console.warn(
      `[Catalog] GET /business/products failed (${status ?? "transport error"}): ${
        productFailure?.message ?? ""
      }`
    );
  }

  const collections: WhapiCatalogCollection[] = [];
  const missingProducts: WhapiCatalogCollection[] = [];
  const collectionFailure =
    collectionsRes.status === "rejected" ? collectionsRes.reason : null;
  if (collectionsRes.status === "fulfilled") {
    const rawCollections = Array.isArray(collectionsRes.value)
      ? collectionsRes.value
      : Array.isArray(collectionsRes.value?.collections)
        ? collectionsRes.value.collections
        : [];
    for (const entry of rawCollections) {
      const collection = normalizeWhapiCollection(entry);
      if (!collection) continue;
      const embedded = Array.isArray(entry?.products) ? entry.products : [];
      if (embedded.length === 0) missingProducts.push(collection);
      collections.push(collection);
    }
    // The list endpoint may omit items; fetch them (bounded) so the picker
    // shows what each collection actually contains.
    const targets = missingProducts.slice(0, 20);
    if (targets.length > 0) {
      const lists = await Promise.all(
        targets.map((collection) =>
          getWhapiCollectionProducts(channelToken, collection.id)
        )
      );
      lists.forEach((list, index) => {
        if (list.length > 0) targets[index].products = list;
      });
    }
  } else {
    const status =
      typeof collectionFailure?.status === "number" ? collectionFailure.status : null;
    console.warn(
      `[Catalog] GET /business/collections failed (${status ?? "transport error"}): ${
        collectionFailure?.message ?? ""
      }`
    );
  }

  let business: WhapiBusinessInfo | null = null;
  if (businessRes.status === "fulfilled") {
    business = normalizeWhapiBusiness(businessRes.value);
  } else {
    const status =
      typeof businessRes.reason?.status === "number" ? businessRes.reason.status : null;
    console.warn(
      `[Catalog] GET /business failed (${status ?? "transport error"}): ${
        businessRes.reason?.message ?? ""
      }`
    );
  }

  const hasData = products.length > 0 || collections.length > 0;
  const primaryFailure = productFailure ?? collectionFailure;
  const failedCompletely =
    Boolean(productFailure && collectionFailure) ||
    (Boolean(primaryFailure) && !hasData);
  if (failedCompletely && primaryFailure) {
    return {
      products,
      collections,
      business,
      status:
        typeof primaryFailure?.status === "number" ? primaryFailure.status : null,
      error: typeof primaryFailure?.message === "string" ? primaryFailure.message : null,
      empty: false,
    };
  }

  return {
    products,
    collections,
    business,
    status: null,
    error: null,
    empty: !hasData,
  };
}

/**
 * Fetch one catalog product (`GET /business/products/{id}`).
 *
 * Inbound "product" messages only carry IDs, so the Inbox resolves the card on
 * demand. Any failure (trial limit, 404, transport) returns null and the card
 * degrades to its id — a product lookup must never block a conversation.
 */
export async function getWhapiProduct(
  channelToken: string,
  productId: string
): Promise<WhapiProduct | null> {
  try {
    const data = await readWhapiJson(
      `/business/products/${encodeURIComponent(productId)}`,
      channelToken
    );
    return normalizeWhapiProduct(data, productId);
  } catch {
    return null;
  }
}

/**
 * Send one catalog product to a chat (`POST /business/products/{id}`).
 * Optional `catalogId` selects the business catalog when the account has more
 * than one.
 */
export async function sendWhapiProduct(
  channelToken: string,
  payload: { to: string; productId: string; catalogId?: string }
): Promise<any> {
  const result = await writeWhapiJson(
    `/business/products/${encodeURIComponent(payload.productId)}`,
    channelToken,
    {
      method: "POST",
      body: {
        to: payload.to,
        ...(payload.catalogId ? { catalog_id: payload.catalogId } : {}),
      },
    }
  );
  if (result && typeof result === "object" && result.sent === false) {
    const error: any = new Error("Catalog item was not sent");
    error.status = 502;
    throw error;
  }
  return result;
}

// ---------------------------------------------------------------------------
// WhatsApp Channels (newsletters)
//
// Broadcast-only: posts go out to `<id>@newsletter` through the normal message
// senders, while channel metadata, history, poll tracking and the paid
// partnership label have dedicated endpoints. Only text, image, video, sticker,
// voice, poll and link posts are supported by WhatsApp (no documents/contacts).
// ---------------------------------------------------------------------------

export type WhapiNewsletter = {
  id: string;
  name: string;
  description: string | null;
  subscribers: number;
  /**
   * Code behind the public share link (`https://whatsapp.com/channel/<code>`).
   * Only the owner/admin view of a channel reports it.
   */
  inviteCode: string | null;
  /** `owner` / `admin` / `subscriber` / `guest`, when the gateway reports it. */
  role: string | null;
  /** `all` | `basic` | `blocklist` | `none`; the edit reply is the source. */
  reactions: string | null;
};

/** Normalise a newsletter payload (`newsletters` list, create and edit replies). */
function normalizeWhapiNewsletter(entry: any): WhapiNewsletter | null {
  if (!entry || typeof entry !== "object") return null;
  const rawId = String(entry.id ?? "").trim();
  if (!rawId) return null;
  const subscribers = Number(
    entry.subscribers ?? entry.subscribers_count ?? entry.subscriber_count ?? 0
  );
  const inviteCode = String(entry.invite_code ?? entry.inviteCode ?? "").trim();
  const role = String(entry.role ?? "").trim();
  const reactions = String(entry.reactions ?? "").trim().toLowerCase();
  return {
    // Some payloads omit the suffix; WhatsApp channel ids always carry it.
    id: rawId.includes("@") ? rawId : `${rawId}@newsletter`,
    name: String(entry.name ?? entry.subject ?? "").trim() || rawId,
    description: String(entry.description ?? "").trim() || null,
    subscribers: Number.isFinite(subscribers) ? subscribers : 0,
    inviteCode: inviteCode || null,
    role: role || null,
    reactions: reactions || null,
  };
}

/** `GET /newsletters` — channels this WhatsApp account follows or owns. */
export async function listWhapiNewsletters(
  channelToken: string,
  count = 100
): Promise<WhapiNewsletter[]> {
  const data = await readWhapiJson(`/newsletters?count=${count}`, channelToken);
  const list: any[] = Array.isArray(data)
    ? data
    : Array.isArray(data?.newsletters)
      ? data.newsletters
      : Array.isArray(data?.channels)
        ? data.channels
        : [];

  return list
    .map((entry) => normalizeWhapiNewsletter(entry))
    .filter((entry): entry is WhapiNewsletter => entry !== null);
}

/**
 * `GET /newsletters/{id}` — metadata of one channel.
 *
 * Unlike the list endpoint, this one reports the channel's `invite_code` (the
 * public share link) and role, which the Share panel needs.
 */
export async function getWhapiNewsletter(
  channelToken: string,
  newsletterId: string
): Promise<WhapiNewsletter | null> {
  const data = await readWhapiJson(
    `/newsletters/${encodeURIComponent(newsletterId)}`,
    channelToken
  );
  return normalizeWhapiNewsletter(data?.newsletter ?? data);
}

/**
 * `POST /newsletters` — create a channel owned by this WhatsApp account.
 *
 * The account must be authorized; the gateway answers 401 otherwise and 400 for
 * an invalid name, both surfaced to the caller as thrown errors.
 */
export async function createWhapiNewsletter(
  channelToken: string,
  payload: { name: string; description?: string }
): Promise<WhapiNewsletter> {
  const data = await writeWhapiJson("/newsletters", channelToken, {
    method: "POST",
    body: payload,
  });
  const newsletter = normalizeWhapiNewsletter(data?.newsletter ?? data);
  if (!newsletter) {
    throw new Error("The gateway did not return a channel id");
  }
  return newsletter;
}

/** `PATCH /newsletters/{id}` — rename a channel or change its description/reactions. */
export async function updateWhapiNewsletter(
  channelToken: string,
  newsletterId: string,
  payload: {
    name?: string;
    description?: string;
    /** `all` = any emoji, `basic` = default set, `blocklist` = custom, `none` = disabled. */
    reactions?: "all" | "basic" | "blocklist" | "none";
  }
): Promise<WhapiNewsletter | null> {
  const data = await writeWhapiJson(
    `/newsletters/${encodeURIComponent(newsletterId)}`,
    channelToken,
    { method: "PATCH", body: payload }
  );
  return normalizeWhapiNewsletter(data?.newsletter ?? data);
}

/** `GET /newsletters/{id}/messages` — post history (newest first). */
export async function getWhapiNewsletterMessages(
  channelToken: string,
  newsletterId: string,
  count = 50
): Promise<any[]> {
  const data = await readWhapiJson(
    `/newsletters/${encodeURIComponent(newsletterId)}/messages?count=${count}`,
    channelToken
  );
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.messages)) return data.messages;
  if (Array.isArray(data?.posts)) return data.posts;
  return [];
}

/**
 * `POST /newsletters/{id}/tracking` — subscribe the account to poll-vote
 * callbacks for this channel. WHAPI tracks **one** channel per account at a
 * time; enabling another silently stops the previous one.
 */
export async function trackWhapiNewsletter(
  channelToken: string,
  newsletterId: string
): Promise<any> {
  return writeWhapiJson(
    `/newsletters/${encodeURIComponent(newsletterId)}/tracking`,
    channelToken,
    { method: "POST" }
  );
}

/**
 * `POST /newsletters/{id}/messages/{messageId}/paid_partnership` — adds
 * WhatsApp's native "paid partnership" label to an existing post.
 */
export async function markWhapiPostPaidPartnership(
  channelToken: string,
  newsletterId: string,
  messageId: string
): Promise<any> {
  return writeWhapiJson(
    `/newsletters/${encodeURIComponent(newsletterId)}/messages/${encodeURIComponent(
      messageId
    )}/paid_partnership`,
    channelToken,
    { method: "POST" }
  );
}

/**
 * `POST /messages/link-preview` — a text post with a rich preview card.
 * Channels render previews for plain text too, so a 404 (endpoint missing on
 * this gateway version) falls back to `sendTextMessage` instead of failing the
 * post.
 */
export async function sendLinkPreviewMessage(
  channelToken: string,
  payload: { to: string; body: string; title?: string; preview?: string }
): Promise<any> {
  try {
    return await writeWhapiJson("/messages/link-preview", channelToken, {
      method: "POST",
      body: payload,
    });
  } catch (error: any) {
    if (error?.status !== 404) throw error;
    return sendTextMessage(channelToken, { to: payload.to, body: payload.body });
  }
}


