# Zernio (Coexistence WhatsApp) Integration Plan

Status: **Proposal — no code written yet.** This document audits the existing Whapi
integration and designs the parallel Zernio (WhatsApp Coexistence) integration, the
provider abstraction, the webhook handler, and the feature-flag system.

> All Zernio endpoint facts below were verified against `docs.zernio.com` on 2026-11-28
> (machine-readable spec at `https://zernio.com/openapi.json`). The two places where a field
> is uncertain are marked ⚠️ and must be confirmed against the OpenAPI spec before coding.

---

## 0. One-line summary

Whapi is the only messaging transport today, hard-wired into ~20 call sites in
`server/routes.ts` with **no provider abstraction**. We introduce a `provider` column on
`channels`, a `server/zernio.ts` client module mirroring `server/whapi.ts`, a
`server/messaging/` dispatch layer with a single `sendMessage(channel, to, message)`
entry point, a `POST /webhooks/zernio` handler that routes by `profiles[].externalId`, and
a feature-flag system layered on the existing `plans`/`subscriptions`/`users` gating.

---

## 1. Audit of the current Whapi integration

Source: full code audit of this repo (2026-11-28). All references are `file:line`.

### 1.1 Message send logic

- **HTTP construction is centralised** in `server/whapi.ts` (1,286 lines). It is the only
  place `https://gate.whapi.cloud/*` message endpoints are built (3 exceptions in §1.3).
- All outbound sends use the **channel token** `channels.whapi_channel_token` (already
  `"Bearer …"`-prefixed), never the partner token.
- Senders in `server/whapi.ts`:

  | Function | Lines | Endpoint |
  |---|---|---|
  | `sendWhapiMessage` | 231–257 | `POST …/messages/text` (legacy twin, unused) |
  | `sendInteractiveMessage` | 280–358 | `POST …/messages/interactive` |
  | `sendCarouselMessage` | 361–405 | `POST …/messages/carousel` |
  | `sendTextMessage` | 408–444 | `POST …/messages/text` |
  | `sendMediaMessage` | 447–511 | `POST …/messages/{image\|video\|audio\|document\|voice\|gif\|sticker}` |
  | `sendLocationMessage` | 514–553 | `POST …/messages/location` |
  | `buildAndSendNodeMessage` | 556–781 | dispatch by `nodeType` (quickReply / list / text / media / location / carousel) |

- **Business orchestration is scattered.** ~10 locations in `server/routes.ts` plus 1 in
  `server/worker.ts` decide *which* sender to call and re-derive the active channel inline:

  | File:line | Context |
  |---|---|
  | `routes.ts:107,110` | booking engine adapter |
  | `routes.ts:2012–2067` | `POST /api/messages/send` |
  | `routes.ts:2445–2512` | `processBulkJob` |
  | `routes.ts:5314–5573` | booking notify (confirm/cancel/reschedule) |
  | `routes.ts:7492` | `POST /api/workflows/test-message` |
  | `routes.ts:10529` | workflow webhook `input.text` resume |
  | `routes.ts:11636` | bulk-webhook carousel fallback |
  | `routes.ts:12096,12140` | `sendAiButtonMessage` / `sendAiListMessage` |
  | `routes.ts:12179–12435` | `sendNodeMessage` (dynamic `await import("./whapi")`) |
  | `worker.ts:586` | booking reminder loop |

- Channel selection is duplicated at each call site, e.g.
  `routes.ts:12076-12078`:
  ```ts
  userChannels.find(ch => ch.status === "ACTIVE" && ch.authStatus === "AUTHORIZED" && ch.whapiChannelToken)
  ```

- **Inconsistency to fix while we are here:** `buildAndSendNodeMessage` re-implements
  text/media/location with bare `fetch` and no `response.ok` check
  (`whapi.ts:681,710,736`), so a Whapi error body is treated as success. The unified
  provider layer should not inherit this.

### 1.2 Webhook handler

Two public (unauthenticated-by-middleware) webhook routes, both inline in
`registerRoutes` (`server/routes.ts:389`). No `express.Router()` exists in the repo.

- **Workflow inbound:** `app.post("/webhooks/whapi/:userId/:webhookToken", …)` —
  `routes.ts:10167`. Auth = **capability token in the URL path**, matched against
  `workflows.webhook_token` (`routes.ts:10201-10230`). Handles only `messages[0]`:
  text, button/list replies, booking steps, `input.text`, first-message fan-out, labels.
  Ignores `from_me`, group chats, and all `statuses`/channel events.
- **Bulk status/reply:** `app.post("/webhooks/bulk/:userId/:bulkWebhookToken", …)` —
  `routes.ts:11429`. Auth = `users.bulk_webhook_token` (`schema.ts:54`). Handles
  `statuses[0]` (delivered/read/failed) and `messages[0]` (replies), writes `bulk_logs`,
  updates `messages.status`, `deliveredAt`, `readAt`, `repliedAt`, `lastReply*`.
- **No HMAC/signature check, no IP allowlist, no rate limit** on either route. Only PayPal
  verifies a signature (`server/paypal-webhooks.ts:61`).

### 1.3 Channel storage — `shared/schema.ts:359-379`

```ts
export const channels = pgTable("channels", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  phone: text("phone").notNull(),
  status: channelStatusEnum("status").notNull().default("PENDING"),
  authStatus: authStatusEnum("auth_status").notNull().default("PENDING"),
  whapiChannelId: text("whapi_channel_id"),
  whapiChannelToken: text("whapi_channel_token"),   // plaintext, "Bearer …" prefixed
  whapiStatus: text("whapi_status"),
  stopped: boolean("stopped").default(false),
  creationTS: timestamp("creation_ts"),
  activeTill: timestamp("active_till"),
  activeFrom: timestamp("active_from"),
  expiresAt: timestamp("expires_at"),
  daysRemaining: integer("days_remaining").notNull().default(0),
  lastExtendedAt: timestamp("last_extended_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
```

- Enums: `channelStatusEnum ["PENDING","ACTIVE","PAUSED"]`, `authStatusEnum
  ["PENDING","AUTHORIZED"]` (`schema.ts:10-11`).
- **No unique index on `whapi_channel_id` or `whapi_channel_token`.** Only the PK + `user_id` FK.
- Types: `Channel` (`schema.ts:1693`), `insertChannelSchema` (`schema.ts:1450-1453`),
  `InsertChannel` (`schema.ts:1694`). No `updateChannelSchema` — updates are
  `Partial<Channel>` (`storage.ts:175`).
- Creation: `POST /api/channels` (`routes.ts:1316`) → plan `channelsLimit` check
  (`1347-1350`) → `whapi.createWhapiChannel` → `storage.createChannel` (writes token/ids
  verbatim, `routes.ts:1375`).
- Token storage is **plaintext**; the only crypto in the repo is bcrypt for passwords
  (`server/auth.ts:48-54`). Zernio stores no per-channel bearer token on our side — the
  SaaS API key is used for all sends — so this is *simpler* for Zernio, not harder.

### 1.4 Provider abstraction

**None.** `channels` has no `provider` column. Every consumer does
`import * as whapi from "./whapi"` and calls it directly. The only true provider registry
in the repo is for LLMs (`server/ai/registry.ts:30`, `server/ai/types.ts`) — that is the
pattern the new messaging layer will mirror.

### 1.5 Auth / multi-tenancy

- JWT in httpOnly cookie `token`, `SESSION_SECRET`, 7-day expiry (`server/auth.ts:8,56-70`).
- `requireAuth` (`auth.ts:72-133`) sets `req.userId`; impersonation sets
  `req.impersonatedUser` / `req.isImpersonating`.
- Channel ownership: `channels.user_id → users.id`. Verified **load-then-compare**:
  `channel.userId !== effectiveUserId` appears 20× (e.g. `routes.ts:1903`), with
  inconsistent 403 vs 404 responses.
- Webhook tenancy today is by `:userId` path param + token.

### 1.6 Plans / feature gating — `shared/schema.ts:82-143`

- `plans` table already has the building blocks for feature flags:
  - `pageAccess` `jsonb` — 17-key boolean map (`dashboard`, `channels`, `send`, `workflows`, …).
  - `features` `jsonb` — a `string[]` (currently empty/unused as a gate).
  - Boolean feature columns: `labelManagementEnabled`, `contactExportEnabled`,
    `safetyMeterEnabled`.
  - Integer limits: `dailyMessagesLimit`, `bulkMessagesLimit`, `channelsLimit`, `chatbotsLimit`, …
- Per-user overrides already exist on `users` (`phonebookLimit`, `customFieldsLimit`,
  `labelManagementAllowed`, `contactExportAllowed`, `safetyMeterAllowed`) and on
  `subscriptions` (`*_override` columns + `pageAccessOverride`).
- **No `features`/`feature_flags` table and no generic `requireFeature()` middleware.**
  Every gate is inline (e.g. `routes.ts:1347`, `1939`, `2956`, `7421`).

### 1.7 Admin UI

- `client/src/pages/admin.tsx` (5,389 lines), `Admin()` at line 1943, 8-tab bar at 2851.
  Plans tab 3351–3487, plan create/edit dialog 3800–3990 → `POST/PUT /api/admin/plans`
  (`routes.ts:9775,9803`).
- `client/src/pages/whapi-settings.tsx` (`/admin/whapi-settings`) — partner token / baseUrl /
  projectId; server handlers `routes.ts:9674,9697,9748`.

### 1.8 Route mounting

- Single Express app; `registerRoutes(app)` at `server/routes.ts:389`. **No
  `express.Router()`.** Routes grouped by banner comment only. Global body parser sets
  `req.rawBody` (`index.ts:30-35`). SPA fallback + error handler registered after routes
  (`index.ts:122-131`). Request logging only logs `/api/*`, not `/webhooks/*`.

---

## 2. Schema changes

### 2.1 `channels.provider` + Zernio columns

Add to `shared/schema.ts` (new `pgEnum` + columns on `channels`):

```ts
export const providerEnum = pgEnum("provider", ["whapi", "zernio"]);

// on channels:
provider: providerEnum("provider").notNull().default("whapi"),
zernioProfileId: text("zernio_profile_id"),   // Zernio profile._id for this channel
zernioAccountId: text("zernio_account_id"),   // Zernio accountId (the phone number)
zernioWabaId: text("zernio_waba_id"),         // ⚠️ WABA id, if Zernio exposes it on the account
zernioPhoneId: text("zernio_phone_id"),       // ⚠️ phone-number id, if exposed
zernioStatus: text("zernio_status"),          // e.g. "CONNECTING" | "CONNECTED" | "DISCONNECTED"
zernioConnectedAt: timestamp("zernio_connected_at"),
```

Rationale / notes:

- `provider` defaults to `"whapi"` so the migration is non-breaking and all existing rows
  stay on Whapi.
- `zernioProfileId` and `zernioAccountId` are the two essential values; `zernioWabaId` /
  `zernioPhoneId` are **optional derived metadata** — Zernio's model is `accountId`
  (one per phone number) rather than Meta's `waba_id` + `phone_number_id` pair, so they may
  not be surfaced at all. Store them nullable and populate only if present.
- Add a **unique index** on `zernio_account_id` (prevent double-connect) and optionally on
  `zernio_profile_id`, mirroring the existing unique indexes on `messages`/`webhook_events`.
- `insertChannelSchema` (`schema.ts:1450`) should allow `provider` (default `"whapi"`).

### 2.2 ⚠️ Key correction: one profile per **channel**, not per user

Zernio rejects a second WhatsApp account on the same profile with
`one_whatsapp_per_profile` (a redirect-flow failure code). Our `plans.channelsLimit` allows
**multiple channels per user**. Therefore `externalId` must be per-channel, not
`customerId`:

```
externalId = `ch_${channel.id}`        // one Zernio profile per channel row
```

This also means the profile can be created *after* the channel row exists (the flow in §3
creates the channel first as `PENDING`), and `zernioProfileId` is written back onto that
channel row — no separate profile mapping table is needed. If we later need a
many-numbers-per-profile model, we can re-key, but per-channel is the safe default.

### 2.3 Migration

- `npm run db:push` (schema change is manual, never auto-deployed — per `AGENTS.md`).
- No data backfill needed: `provider` defaults to `whapi`, new columns are nullable.

---

## 3. Hosted signup flow (step-by-step)

Config: `ZERNIO_API_KEY` (SaaS workspace API key) and `ZERNIO_BASE_URL`
(default `https://zernio.com/api/v1`), added to `.env` / `settings` exactly like
`WHAPI_PARTNER_TOKEN` is today (`server/whapi.ts:7-18`). Auth header
`Authorization: Bearer <ZERNIO_API_KEY>`.

Zernio endpoints (verified):

| Step | Call | Notes |
|---|---|---|
| Create profile | `POST /v1/profiles` `{ name, externalId }` → `201 { profile: { _id, … } }` | `externalId` unique; `GET /v1/profiles?externalId=` recovers it |
| Get connect URL | `GET /v1/connect/whatsapp?profileId=…&redirect_url=…&signup=hosted&onboarding=business_app` → `200 { authUrl }` (no `state` in hosted mode) | hosted page valid 60 min |
| Confirm connection | `account.connected` webhook | `profiles[0].externalId` + `account.accountId` |
| Read account | `GET /v1/accounts/{accountId}` | phone/username, status, quality rating |

Flow:

1. **Client clicks "Connect WhatsApp (Coexistence)"** on a channel (or creates a channel
   and immediately connects). Frontend calls a new `POST /api/channels/:id/zernio/connect`.
2. **Backend creates the channel row first** (reusing `POST /api/channels`, now with
   `provider: "zernio"`), so it has a stable `channel.id`.
3. **Backend creates the Zernio profile** (idempotent by `externalId`):
   `POST /v1/profiles { name: channel.label, externalId: "ch_" + channel.id }`, and on a
   duplicate/`409`-style condition does `GET /v1/profiles?externalId=ch_<id>` to recover
   `_id`. Store it as `channels.zernio_profile_id`.
4. **Backend builds the connect URL:**
   `GET /v1/connect/whatsapp?profileId=<_id>&redirect_url=<APP_ORIGIN>/zernio/callback&signup=hosted&onboarding=business_app`.
   Optionally pin the number with `expectedPhoneNumber` to prevent wrong-number connects.
5. **Backend returns `{ authUrl }`** to the frontend.
6. **Frontend redirects** the client to `authUrl` (full-page redirect; it is a
   zernio.com-hosted page that opens Meta's Embedded Signup popup).
7. **Client completes Meta's flow** on zernio.com, choosing the WhatsApp Business Account
   and number (coexistence = "connect existing WhatsApp Business app").
8. **Zernio redirects** back to `redirect_url` with query params. Hosted success params:
   `connected=whatsapp`, `profileId`, `accountId`, `username` (+ `connect_token`).
   Hosted failures: `error` ∈ { `connection_cancelled`, `session_expired`,
   `one_whatsapp_per_profile`, `whatsapp_number_already_connected`,
   `whatsapp_number_pinned_to_profile`, `whatsapp_coexistence_not_registered`,
   `payment_required`, `whatsapp_error` }.
9. **Zernio also fires `account.connected`** webhook (see §5), carrying
   `profiles[0].externalId` and `account.accountId`. Backend resolves `externalId` →
   `channels.id` and writes `zernio_account_id` (+ `zernio_waba_id`/`zernio_phone_id` if
   present), `zernio_status = "CONNECTED"`, `authStatus = "AUTHORIZED"`,
   `status = "ACTIVE"`.

The redirect callback (step 8) is treated as **advisory** (nice UX: show "connected!"); the
`account.connected` webhook is the **source of truth** for persisting the account id. This
handles the case where the browser tab is closed before redirect.

> **Operational note (coexistence):** a coexistence number pairs with **one provider at a
> time**. A number migrating Whapi → Zernio must be disconnected from Whapi first
> (WhatsApp Business app → Settings → Account → Business Platform → Disconnect), then run
> the Zernio connect flow and re-scan the QR in the same app. The connect UI must warn
> about this.

> **Cross-site redirect note:** when `redirect_url` is an http(s) URL on a non-zernio.com
> domain, Zernio first lands the user on `https://zernio.com/connect/continue?to=<url>` (a
> one-click "continue" page). Plan the callback copy accordingly.

---

## 4. Unified `sendMessage` function

### 4.1 New module layout

```
server/messaging/
  types.ts        // MessagingProvider interface + SendMessage input/output types
  index.ts        // getProvider(channel) → provider; sendMessage() dispatcher
  whapi.ts        // adapter wrapping the existing server/whapi.ts senders
  zernio.ts       // adapter implementing the interface against server/zernio.ts
server/zernio.ts  // low-level Zernio HTTP client (mirrors server/whapi.ts)
```

### 4.2 Interface

```ts
// server/messaging/types.ts
export type MessagePayload =
  | { kind: "text"; body: string }
  | { kind: "interactive"; header?: string; body: string; footer?: string;
      buttons?: Array<{ type: "reply" | "url" | "call"; title: string; id?: string; url?: string; phone?: string }>;
      list?: { label: string; sections: Array<{ title?: string; rows: Array<{ id: string; title: string; description?: string }> }> } }
  | { kind: "media"; media: string; mediaType?: string; caption?: string }
  | { kind: "location"; latitude: number; longitude: number; name?: string; address?: string }
  | { kind: "carousel"; body: string; cards: Array<{ id: string; media: string; text: string; buttons?: unknown[] }> };

export interface MessagingProvider {
  readonly id: "whapi" | "zernio";
  sendMessage(channel: Channel, to: string, payload: MessagePayload): Promise<SendResult>;
  sendTemplate(channel: Channel, to: string, template: { name: string; language: string; params?: string[] }): Promise<SendResult>;
  getHealth(channel: Channel): Promise<unknown>;
}

export interface SendResult {
  providerMessageId: string;       // whapi: message id; zernio: platformMessageId (or message.id)
  conversationId?: string;         // zernio only
}
```

### 4.3 Dispatcher

```ts
// server/messaging/index.ts
export function getProvider(channel: Channel): MessagingProvider {
  return channel.provider === "zernio" ? zernioProvider : whapiProvider;
}

export async function sendMessage(channel: Channel, to: string, payload: MessagePayload) {
  const provider = getProvider(channel);
  try {
    const result = await provider.sendMessage(channel, to, payload);
    return { ok: true, ...result };
  } catch (err) {
    // unified error envelope; maps provider-specific codes (whapi 524, zernio 131056, …)
    return { ok: false, error: normalizeError(err) };
  }
}
```

### 4.4 Zernio adapter — send mapping

Zernio sends are conversation-centric. The **universal "send to a phone number"** call is
`POST /v1/inbox/conversations` (create-conversation), which appends to the existing thread
if one already exists:

```ts
// server/zernio.ts (low level)
// POST /v1/inbox/conversations
//   body: { accountId, participantId: "<E.164>", message?, templateName?, templateLanguage?,
//           templateParams?, category?, linkPreview? }
// If a conversation exists, the message is appended to it. Otherwise a thread is opened.
export async function sendToNumber(accountId: string, to: string, body: {
  message?: string; templateName?: string; templateLanguage?: string; templateParams?: string[];
}): Promise<any>
```

Mapping table:

| Our `MessagePayload` | Zernio call |
|---|---|
| `text` (24h window open) | `POST /v1/inbox/conversations` `{ accountId, participantId: to, message: body }` |
| `text` (window closed / template) | same endpoint with `templateName`/`templateLanguage`/`templateParams` |
| `interactive` (buttons/list) | ⚠️ `POST /v1/inbox/conversations/{conversationId}/messages` with `interactive` field (or template with button components); exact field shape to confirm |
| `media` | `POST /v1/media/upload-direct` → URL, then send with `attachmentUrl` on the message/conversation endpoint |
| `location` | ⚠️ confirm Zernio's location field (may need a template/flow); fallback: send text with a maps link |
| `carousel` | ⚠️ not natively supported by WhatsApp API outside templates; map to a list/buttons template or a sequence of media messages |

Zernio per-recipient rate limit (~10 msgs/min, error `131056`) and the `Idempotency-Key`
header (24h replay) should be adopted by the adapter — the Whapi path has no equivalent, so
the adapter normalises retries.

### 4.5 Whapi adapter

Thin wrapper over the existing `server/whapi.ts` senders (no behaviour change), plus a fix
for the `buildAndSendNodeMessage` bare-`fetch` branches (§1.1) to route through the
`response.ok`-checked senders.

### 4.6 Rollout of the dispatcher

Phase it: first introduce `sendMessage(channel, to, payload)` and route the **workflow
send path** (`sendNodeMessage`, `routes.ts:12146` — the highest-volume path) through it;
then migrate the remaining 9 call sites. Each call site changes from a `whapi.sendX(...)`
call to `messaging.sendMessage(channel, to, payload)`; the `channels.provider` branch is
then invisible to business logic.

---

## 5. Zernio webhook handler

### 5.1 Route

New public route inside `registerRoutes` (`server/routes.ts`, under the `// WEBHOOKS`
banner near `10107`):

```ts
app.post("/webhooks/zernio/:token", async (req: Request, res: Response) => { … });
```

One endpoint for the whole SaaS workspace (Zernio webhooks are per-workspace, not
per-user). Unlike Whapi, **no per-user path segment** — routing is by
`profiles[].externalId`.

### 5.2 Auth & validation

Two layers, both cheap:

1. **Path token** — a static `settings` value (`zernio_webhook_token`,
   `gen_random_uuid()::text`), mirroring `workflows.webhook_token`. On mismatch →
   `401 {"error":"Invalid webhook token"}`. This is the primary gate, consistent with the
   existing handlers.
2. **Signature (recommended, enable after the client lands)** — Zernio sends
   `X-Zernio-Signature` (HMAC-SHA256 **hex**, same algorithm as Whapi/Kapso) and
   `X-Zernio-Event-Id`. Verify against the `secret` returned by `POST /v1/webhooks/settings`
   (store it as `settings.zernio_webhook_secret`). Use `req.rawBody` (already captured at
   `index.ts:32-34`).

### 5.3 Dedupe

Reuse the existing `webhook_events` table (unique `(provider, event_id)`,
`schema.ts:350-352`): insert with `provider = "zernio"`, `event_id = payload.id` (or the
`X-Zernio-Event-Id` header). On conflict, skip. Respond `200` always for handled/ignored
events so Zernio stops retrying.

### 5.4 Event routing

```ts
const event = payload.event;                     // e.g. "message.received"
const externalId = payload.profiles?.[0]?.externalId;  // "ch_<id>"
const accountId = payload.account?.accountId
               ?? payload.message?.accountId;    // ⚠️ confirm accountId location per event
const channel = await db.select().from(channels)
  .where(eq(channels.zernioAccountId, accountId));   // accountId → channel (source of truth)
// fallback: externalId === "ch_<id>" → channels.id
```

Resolve the owning channel via **`zernio_account_id`** (present on every event) or, when
absent (e.g. a connect-time event), via `externalId`. Then scope to `channels.userId` for
all downstream writes.

### 5.5 Events to handle

| Event | Action |
|---|---|
| `account.connected` | set `zernio_account_id`, `zernio_status="CONNECTED"`, `authStatus="AUTHORIZED"`, `status="ACTIVE"`, `zernio_connected_at=now()` |
| `account.disconnected` | set `zernio_status="DISCONNECTED"`, `authStatus="PENDING"` (surface "reconnect" in UI) |
| `message.received` | `direction === "incoming"` only. Skip `metadata.standby` unless we take over the conversation. Map to the existing workflow entry path (the `routes.ts:10264` `from_me` / `text.body` logic), reading `message.text`, `message.attachments[]`, `metadata.interactiveType`/`interactiveId` for button/list taps. Set `messages.provider_message_id = message.platformMessageId` (or `message.id`). |
| `message.sent` | `direction === "outgoing"`. **Important for coexistence:** this fires for messages sent from the WhatsApp Business app too. Reconcile our `messages` rows (link to `platformMessageId`) rather than double-inserting. |
| `message.delivered` / `message.read` / `message.failed` | mirror the bulk-status handler (`routes.ts:11772-11806`): set `status`, `deliveredAt`, `readAt`, `error`. |
| anything else | log + `200` |

`message.received` for a **coexistence** number may also surface messages the merchant
already read/replied-to in the phone app; `message.sent` (`direction: outgoing`) is how
their hand-typed replies appear. The handler must treat incoming as "could be already
handled elsewhere" and not blindly auto-reply (the existing Whapi flow already guards on
`from_me`; the Zernio equivalent is `direction` + `standby`).

### 5.6 Registering the webhook on Zernio

One-time setup (admin action, or at boot if not present):
`POST /v1/webhooks/settings` `{ name: "OmniPlus", url: "<APP_ORIGIN>/webhooks/zernio/<token>",
events: ["account.connected","account.disconnected","message.received","message.sent",
"message.delivered","message.read","message.failed"], profileIds: [ ...all zernioProfileIds ] }`.
Keep the `profileIds` allowlist updated as channels are added (the user requirement:
"Set via POST /v1/webhooks/settings with profileIds allowlist").

---

## 6. Feature flag design

### 6.1 Model

Reuse the existing gating pattern (no new table). Add a small helper `requireFeature` and
a `features` map keyed by stable string ids:

```ts
// shared/features.ts
export const FEATURE_IDS = ["zernio_coexistence", "r2_storage", "unified_inbox"] as const;
export type FeatureId = typeof FEATURE_IDS[number];
```

Layering (later wins), mirroring `effective-limits` (`routes.ts:9307`):

1. **Plan default** — `plans.features` `jsonb string[]` (already exists, `schema.ts:126`).
2. **Subscription override** — new `subscriptions.features` `jsonb string[]` (nullable) or
   `subscriptions.features_override` `jsonb` `{ [featureId]: boolean }`.
3. **User override** — new `users.features` `jsonb` `{ [featureId]: boolean }` (per-user
   toggle for support/allow-listing), consistent with `users.labelManagementAllowed` etc.

Resolver (single source of truth):

```ts
// server/features.ts
export function resolveFeatures(user, subscription, plan): Record<FeatureId, boolean> {
  const fromPlan = new Set((plan?.features ?? []) as string[]);
  const sub = subscription?.features ?? {};
  const usr = user?.features ?? {};
  const out = {};
  for (const f of FEATURE_IDS) {
    out[f] = usr[f] ?? sub[f] ?? fromPlan.has(f);
  }
  return out;
}

export function requireFeature(feature: FeatureId) {
  return (req, res, next) => {
    const flags = resolveFeatures(req.user, req.subscription, req.plan);
    if (!flags[feature]) return res.status(403).json({ error: "Feature not available on your plan" });
    next();
  };
}
```

Where `req.subscription` / `req.plan` are populated by a `loadPlanContext` middleware (or
fetched inline as `GET /api/me` already does at `routes.ts:693-760`).

### 6.2 Gating the Zernio features

- `POST /api/channels` with `provider:"zernio"` → `requireFeature("zernio_coexistence")`.
- `zernio_coexistence` also gates the connect URL endpoint and the Zernio webhook writes.
- `r2_storage` and `unified_inbox` are future features; registering them now only requires
  the resolver + a `plans.features` entry — no code path yet.

### 6.3 Admin UI toggles

In `client/src/pages/admin.tsx`:

- **Plans tab** (edit dialog, 3800–3990): add a "Features" checkbox group bound to
  `plans.features[]` (three checkboxes: Zernio coexistence, R2 storage, Unified inbox).
  The dialog already POST/PUTs `/api/admin/plans`; extend the payload with `features`.
- **Users & Billing tab** (user drawer, 2863–3049): add a per-user feature override
  (three-state: Inherit / On / Off) bound to `users.features`, next to the existing
  `labelManagementAllowed` / `contactExportAllowed` / `safetyMeterAllowed` toggles.
- **New "Zernio" settings card** (mirror `whapi-settings.tsx`): `ZERNIO_API_KEY`,
  base URL, webhook signing secret + webhook URL, and a "Register webhook on Zernio"
  button (calls the one-time setup in §5.6) and a "Test" button
  (`POST /v1/webhooks/test`).

### 6.4 Why not a separate `features` table

A `features` table (feature → plan rows) is the "correct" relational model, but the repo
already ships `plans.features jsonb`, `pageAccess jsonb`, and three boolean feature columns
with per-user overrides. Adding a parallel table now would create a *third* gating
mechanism to migrate. The `string[]` + `jsonb` override approach is a strict extension of
what exists, is one migration, and can be refactored to a table later if features grow
beyond a handful.

---

## 7. Implementation order

Phased, each phase independently shippable and testable.

### Phase 0 — Config & feature flag foundation
- `shared/schema.ts`: `providerEnum`, `channels.provider` + `zernio_*` columns,
  `subscriptions.features`, `users.features`; unique index on `zernio_account_id`.
- `shared/features.ts`: `FEATURE_IDS` + types.
- `server/features.ts`: `resolveFeatures` + `requireFeature`.
- `server/storage.ts`: expose the new columns (create/update already take `Partial`).
- Manual `npm run db:push` (never auto-deployed).
- **Tests:** unit tests for `resolveFeatures` layering.

### Phase 1 — Zernio client + send dispatcher
- `server/zernio.ts`: `createProfile`, `getProfileByExternalId`, `getConnectUrl`,
  `sendToNumber`, `sendToConversation`, `uploadMedia`, `registerWebhook`, `getAccounts`.
- `server/messaging/types.ts`, `whapi.ts`, `zernio.ts`, `index.ts`.
- Refactor `sendNodeMessage` (`routes.ts:12146`) to `messaging.sendMessage`.
- **Tests:** `zernio.ts` against a recorded/mocked HTTP layer; dispatcher chooses provider
  by `channel.provider`.

### Phase 2 — Connect flow
- `POST /api/channels` accepts `provider:"zernio"` (gated by `zernio_coexistence`).
- `POST /api/channels/:id/zernio/connect` (create profile → get connect URL).
- `GET /zernio/callback` frontend route (advisory UI only).
- Admin "Zernio settings" card + webhook registration.
- **Tests:** idempotent profile create (duplicate externalId recovers `_id`).

### Phase 3 — Webhook handler
- `POST /webhooks/zernio/:token` + signature + dedupe via `webhook_events`.
- Event handling: `account.connected/disconnected`, `message.received/sent`,
  `message.delivered/read/failed`, mapped onto the existing workflow/bulk write paths.
- **Tests:** fixture payloads for each event; dedupe on repeated `event_id`; externalId →
  channel resolution.

### Phase 4 — Migrate remaining send sites & media
- Route the other 9 call sites (bulk, booking, AI buttons, reminders) through the
  dispatcher.
- Media upload path (`sendMediaMessage` → `upload-direct` + `attachmentUrl`).
- **Tests:** bulk send over Zernio (template + Direct Send), booking notify, reminder loop.

### Phase 5 — Feature flags UI + pricing wiring
- Plans tab feature checkboxes; user-drawer overrides.
- Meter/billing note: Zernio's 10,000 free messages/month is **shared across the whole
  SaaS workspace**, then $1/10,000; first 2 connected accounts free, then $6/$3/$1 tiered.
  Track per-channel sends (extend `ai_usage_logs` or a new `provider_usage` table) so we can
  reconcile against Zernio usage and reflect it in our own plan pricing.
- **Tests:** admin UI gating; `requireFeature` blocks un-entitled plans.

---

## Appendix — risks & open questions (⚠️ to confirm against `zernio.com/openapi.json`)

1. **Account object fields:** whether `zernio_waba_id` / `zernio_phone_id` exist on the
   account object, or only `accountId` (which already encodes the phone number).
2. **Interactive/list/carousel/location sends:** exact request fields on Zernio's
   message/conversation endpoints; confirm the `interactive` field shape and whether
   carousel/location require templates/flows.
3. **Media:** confirm `POST /v1/media/upload-direct` returns a URL acceptable as
   `attachmentUrl` in the same send, and the supported media types/size caps.
4. **`message.received`/`message.sent` payload:** the `accountId` location on the message
   object (used for channel resolution) — docs show `message.id`, `conversationId`,
   `platformMessageId`, `direction`; confirm the account link field.
5. **Webhook secret:** `POST /v1/webhooks/settings` returns `secret` only to owner/admins;
   confirm our API key role returns it (needed for signature verification).
6. **Coexistence hand-off:** with `message.sent` firing for app-originated messages, define
   the exact dedupe rule so a merchant's own reply isn't re-recorded as an API send.
7. **Zernio account limit on our plan:** confirm whether the "first 2 accounts free" tier
   applies per-profile or per-workspace, and how `channelsLimit` should map to it.
