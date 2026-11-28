# Zernio API — Verified Findings

Source of truth for the Zernio integration. Extracted from
`https://zernio.com/openapi.json` (version `1.870.0`) on 2026-11-28.

**Base URL:** `https://zernio.com/api/v1` (spec `info` says `https://zernio.com/api`;
all paths are prefixed `/v1/`). Auth: `Authorization: Bearer <API_KEY>`.

---

## 1. Account object — does it include `waba_id` / `phone_id`?

**Yes, but only via REST, not the webhook.**

The account object (`GET /v1/accounts/{accountId}`) carries a `metadata` object with
WhatsApp-specific fields, **including both Meta ids**:

| Field | Meaning |
|---|---|
| `metadata.wabaId` | WhatsApp Business Account ID |
| `metadata.phoneNumberId` | Meta phone number ID |
| `metadata.displayPhoneNumber` | formatted phone (`"+1 555-123-4567"`) |
| `metadata.qualityRating` | `GREEN`/`YELLOW`/`RED`/`UNKNOWN` |
| `metadata.nameStatus` | display-name review status (`APPROVED`/`PENDING_REVIEW`/`DECLINED`/`NONE`) |
| `metadata.messagingLimitTier` | `TIER_250`/`TIER_1K`/`TIER_10K`/`TIER_100K`/`TIER_UNLIMITED` |
| `metadata.verifiedName` | Meta-verified display name |

**The `account.connected` webhook does NOT carry `wabaId`/`phoneNumberId`.** Its `account`
object has only: `accountId`, `profileId`, `platform`, `username`, `displayName`,
`reconnected?`, `replacedAccountId?`.

⇒ **Implementation consequence:** after `account.connected`, call
`GET /v1/accounts/{accountId}` to populate `channels.zernio_waba_id` and
`channels.zernio_phone_id` from `metadata.wabaId` / `metadata.phoneNumberId`. These are
optional/derived; the essential store is `zernio_account_id`.

---

## 2. Message shapes (send side)

Send endpoints:

- `POST /v1/inbox/conversations` — create a conversation; if one already exists with the
  recipient, the message is **appended to the existing thread**. This is the universal
  "send to a phone number" endpoint. Body: `accountId` (required) + `participantId`
  (WhatsApp: phone in international format, digits only) + content.
- `POST /v1/inbox/conversations/{conversationId}/messages` — send into an existing thread.
  Body: `accountId` (required) + content.

Both share the same content fields (send endpoint has a few more). Verified field shapes:

| Our message type | Zernio fields |
|---|---|
| **Text** | `message` (string) |
| **Media** | `attachmentUrl` (public URL) + `attachmentType` ∈ `image`/`video`/`audio`/`file`; optional `attachmentName` (document filename), `voiceNote: true` (audio → voice note, requires `.ogg`/OPUS) |
| **Reply buttons** | `buttons[]` (max 3) — `{ type: "postback", title, payload }`. On WhatsApp `type`/`url`/`phone` are ignored; `payload` is returned as the reply id on `message.received` (`metadata.interactiveId`) |
| **List message** | `interactive` `{ type:"list", header?, body:{text}, footer?, action:{ button, sections:[{ title?, rows:[{ id, title, description? }] }] } }` |
| **CTA URL button** | `interactive` `{ type:"cta_url", body:{text}, action:{ name:"cta_url", parameters:{ display_text, url } } }` |
| **Carousel** | Template-based: `template` `{ elements:[{ name, language, components }] }` (approved carousel template), with per-card overrides via `templateCards[]` on create-conversation; OR `interactive.type:"carousel"` (media carousel) |
| **Location** | `location` `{ latitude, longitude, name?, address? }` |
| **Contact cards** | `contacts[]` `{ name:{ formatted_name }, phones:[{ phone, type }], emails:[{ email, type }] }` |
| **Template** | send: `template` `{ elements:[{ name, language, components }] }`; create: `templateName` + `templateLanguage` + `templateParams[]` (flat, header→body→URL buttons) + `templateButtonParams[]` (`{index, subType, value}`) + `templateCards[]` (carousel) |
| **Outside 24h window (no template)** | `category: "utility"` (Meta Direct Send; utility only, not marketing) |
| **Quote-reply** | `replyTo` (WhatsApp `wamid`) |

Rules that matter:

- `interactive` takes priority over `buttons`/`quickReplies`; all interactive messages are
  **session messages** (only inside the 24h window).
- `category` cannot combine with `template`, `attachments`, `location`, or `contacts`.
- WhatsApp `buttons` render as reply buttons; media header + buttons = one message with
  header/body/buttons (`attachmentUrl` image/video/file + `buttons`).
- Per-recipient rate limit: ~10 msgs/min (Meta error `131056`); use `Idempotency-Key`
  header for safe retries (24h replay).

---

## 3. Webhook signature

- **Header:** `X-Zernio-Signature`
- **Algorithm:** HMAC-SHA256 (hex) — **only present when the subscription has a `secret`.**
- Accompanying headers on every delivery:
  - `X-Zernio-Event` — the event name (e.g. `message.received`)
  - `X-Zernio-Event-Id` — the payload's `id` (a UUID generated once per event; identical
    on retries and redeliveries → the dedupe key)
- Legacy `X-Late-*` copies of the three headers still sent; will be removed in a future
  major version.
- The `secret` is returned by `GET /v1/webhooks/settings` **only to the account owner and
  admins** (and their API keys).
- Webhook registration: `POST /v1/webhooks/settings` requires `name`, `url`, `events`
  (≥1). Optional filters: `profileIds[]`, `accountIds[]`, `disabledResourceGroups[]`. Max
  50 webhooks per user. Auto-disable after 3 days of no successful delivery + 20
  consecutive terminal failures.

---

## 4. Webhook event payloads

Common envelope for **all** events: `{ id, event, profiles?, test?, timestamp }`.

- `profiles` = `WebhookProfiles` array of `{ id, externalId }` — **`externalId` is the
  routing key you set on the profile; `null` when none is set.** Use it to route to your
  tenant without a Zernio profile-id lookup.
- `test: true` only on samples sent by `POST /v1/webhooks/test`.
- Top-level `id` is the event id (dedupe key), **never** an account/resource id.

### 4.1 `account.connected`

```jsonc
{ "id": "...", "event": "account.connected",
  "profiles": [{ "id": "<profileId>", "externalId": "ch_1" }],
  "account": { "accountId": "...", "profileId": "...", "platform": "whatsapp",
               "username": "+966...", "displayName": "…", "reconnected": false },
  "timestamp": "…" }
```

- `account.accountId` is the id used in `/v1/accounts/{accountId}`.
- `reconnected: true` when a reconnect restored an existing account in place (keeps the
  same `accountId`).

### 4.2 `message.received`

Envelope + `message`, `conversation`, `account` objects.

- **Routing:** `account.accountId` (and `account.id` carries the same value, kept for
  backward compatibility). `account.profileId` is the Zernio profile id. **`profileId` is
  omitted on the shared WhatsApp sandbox account.**
- `message` object (required fields): `id`, `conversationId`, `platform`, `platformMessageId`,
  `direction` (`"incoming"`), `text` (string|null), `attachments[]`, `sender`, `sentAt`,
  `isRead`.
  - `message.sender` (WhatsApp): `id` = phone **without** leading `+` (or
    `businessScopedUserId`), `phoneNumber` = E.164 (nullable during BSUID rollout),
    `businessScopedUserId`, `whatsappUsername`, `contactId`.
  - `message.attachments[].type` ∈ image/video/file/sticker/audio/share; on WhatsApp
    inbound, `url` points at authenticated `GET /v1/whatsapp/media/{mediaId}`
    (needs `Authorization: Bearer`). Download promptly (Meta retention window).
- `metadata` (WhatsApp) carries, among others:
  - `standby` (see §5)
  - `interactiveType` ∈ `button_reply` / `list_reply` / `nfm_reply`
  - `interactiveId` (tapped button/list row id you supplied)
  - `buttonPayload` (template button payload)
  - `flowResponseData` / `flowResponseJson` / `nfmReplyName` (Flow submissions)
  - `location` `{latitude, longitude, name?, address?}` (user-shared pin)
  - `contacts[]` + `contactsOrigin` (`contact_request` vs `other`)
  - `quotedMessageId` / `quotedMessage` (quote-reply)
  - `referral` (CTWA/CTM attribution), `order`, `referredProduct`, `forwarded`,
    `frequentlyForwarded`, `unsupported` (Meta error 131051/131052)

### 4.3 `message.sent`

Same `message`/`conversation`/`account` shape, `direction: "outgoing"`, plus:

- **`source`** ∈ `whatsapp_business_app` (coexistence, typed in the phone app) /
  `cloud_api` (through Zernio) / `meta_business_agent`.
- **`sentVia`** ∈ `human` / `api` / `broadcast` / `sequence` / `workflow` /
  `comment_automation` / `bulk-api` / `null`. **`null` = not sent through Zernio**
  (e.g. typed in the platform's own app, or a Meta automated reply).
- `pricing`, `billingConversation` (WhatsApp cost metadata).
- `metadata` mirrors the sent content (templateName/language/header/footer/buttons,
  location, contacts, quotedMessageId, unsupported).

**Coexistence dedup rule:** a merchant's own reply arrives as `message.sent` with
`source: "whatsapp_business_app"` (and `sentVia: null`). Our API sends arrive as
`source: "cloud_api"` / `sentVia: "api"`. Match on `message.platformMessageId` to avoid
re-recording an API send; treat `whatsapp_business_app` sends as inbound replies to record.

---

## 5. `standby` flag (coexistence / handover)

**Yes.** On `message.received`, `metadata.standby: true` means the inbound arrived on
Meta's **standby path** because another app owns the conversation — specifically **Meta
Business Agent on WhatsApp** (or another handover receiver on Facebook/Instagram). That
other app answers it; Zernio only observes and runs no automation.

To take control back:

- **WhatsApp:** sending a reply takes control back.
- Facebook / Instagram (Page-connected): a send attempts `take_thread_control` once.
- Instagram Login connections: cannot take/request control.

---

## 6. Other implementation notes

- **Base URL / auth:** `https://zernio.com/api/v1`, `Authorization: Bearer <key>`.
- **Profiles:** `POST /v1/profiles { name, externalId }` → `201 { profile: { _id, … } }`;
  `externalId` is unique among your profiles → idempotent. Recover with
  `GET /v1/profiles?externalId=…`.
- **Connect:** `GET /v1/connect/whatsapp?profileId=&redirect_url=&signup=hosted&onboarding=business_app`
  → `200 { authUrl }` (no `state` in hosted mode). Hosted page valid 60 min. Success
  redirect params: `connected=whatsapp`, `profileId`, `accountId`, `username`
  (+ `connect_token` for API-key callers).
- **One WhatsApp account per profile:** error `one_whatsapp_per_profile`. ⇒ one Zernio
  profile per channel (`externalId = "ch_<channelId>"`).
- **`message.delivered` / `message.read` / `message.failed`** exist as separate inbox
  events (analogous to Whapi statuses), under `WebhookPayloadMessageDeliveryStatus`.
