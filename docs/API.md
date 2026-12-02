# Omni Plus — White-Label Messaging API (v1)

Send WhatsApp messages from your own software (CRM, ERP, helpdesk) through Omni Plus.
Your systems talk to Omni Plus only: the underlying WhatsApp connection, Meta
templates and provider credentials stay inside the platform.

- **Base URL:** `https://wt.omniplus-bh.com`
- **Format:** JSON over HTTPS
- **Authentication:** `Authorization: Bearer <api_key>`

---

## 1. Getting an API key

1. Sign in to Omni Plus.
2. Open **Settings → API Access**.
3. If your plan includes API access, enter a name (for example `CRM production`)
   and click **Generate New API Key**.
4. Copy the key immediately. It is shown **once**; only a hash is stored on the
   server. If you lose it, revoke it and generate a new one.

Keys look like `omni_live_XXXXXXXXXXXXXXXXXXXXXXXX`. Treat them like passwords:

- Send them only in the `Authorization` header, never in URLs.
- Use one key per integration so you can revoke it independently.
- Revoking a key takes effect immediately.

If **Settings → API Access** shows a locked state, your current plan does not
include API access. Upgrade to a plan that does, then return to the page.

---

## 2. Authentication

Every request must include:

```http
Authorization: Bearer omni_live_XXXXXXXXXXXXXXXXXXXXXXXX
Content-Type: application/json
```

Missing, malformed, revoked or plan-disabled keys are rejected with `401`/`403`
(see [Errors](#6-errors)).

---

## 3. List your channels

`GET /api/v1/channels`

Returns the channels this key may send from. Use the `id` value as `channelId`
in send requests.

```bash
curl "https://wt.omniplus-bh.com/api/v1/channels" \
  -H "Authorization: Bearer omni_live_XXXXXXXXXXXXXXXXXXXXXXXX"
```

```json
{
  "success": true,
  "channels": [
    {
      "id": 12,
      "name": "Sales line",
      "type": "coexistence",
      "status": "ACTIVE",
      "authorized": true,
      "expiresAt": "2027-01-31T00:00:00.000Z"
    }
  ]
}
```

`type` is `coexistence` (Meta / WhatsApp Business Coexistence) or `qr` (QR
connection). Template messages are supported on `coexistence` channels only.

---

## 4. Send a message

`POST /api/v1/messages/send`

### 4.1 Common fields

| Field       | Type   | Required | Description                                      |
| ----------- | ------ | -------- | ------------------------------------------------ |
| `channelId` | number | yes      | Channel id from `GET /api/v1/channels`           |
| `to`        | string | yes      | Recipient phone number in international format, digits only or with `+` (e.g. `97333123456`) |
| `type`      | string | yes      | `"template"` or `"text"`                         |

The channel must belong to your account, be `ACTIVE`, authorized, and not
expired. The send counts against your plan's daily single-message limit.

### 4.2 Template message (`type: "template"`)

Business-initiated messages must use an **approved Meta template**.

| Field          | Type     | Required | Description                                        |
| -------------- | -------- | -------- | -------------------------------------------------- |
| `templateName` | string   | yes      | Meta template name, e.g. `order_update`            |
| `language`     | string   | no       | Template language code, default `en`               |
| `parameters`   | string[] | no       | Positional body values for `{{1}}`, `{{2}}`, …     |

```bash
curl -X POST "https://wt.omniplus-bh.com/api/v1/messages/send" \
  -H "Authorization: Bearer omni_live_XXXXXXXXXXXXXXXXXXXXXXXX" \
  -H "Content-Type: application/json" \
  -d '{
    "channelId": 12,
    "to": "97333123456",
    "type": "template",
    "templateName": "order_update",
    "language": "en",
    "parameters": ["Ahmed", "ORD-1024"]
  }'
```

The template must exist on the channel and be `APPROVED`. Sending a template on
a `qr` channel returns `400`.

### 4.3 Text message (`type: "text"`)

| Field  | Type   | Required | Description         |
| ------ | ------ | -------- | ------------------- |
| `body` | string | yes      | Message text        |

```bash
curl -X POST "https://wt.omniplus-bh.com/api/v1/messages/send" \
  -H "Authorization: Bearer omni_live_XXXXXXXXXXXXXXXXXXXXXXXX" \
  -H "Content-Type: application/json" \
  -d '{
    "channelId": 12,
    "to": "97333123456",
    "type": "text",
    "body": "Hello from our CRM"
  }'
```

Text works on both channel types. On Coexistence channels, free-form
text is only delivered inside Meta's 24-hour customer service window; outside
that window use an approved template.

### 4.4 Success response

```json
{
  "success": true,
  "messageId": "wamid.HBgMOTczMzMxMjM0NTYVAgARGBI...",
  "providerMessageId": "wamid.HBgMOTczMzMxMjM0NTYVAgARGBI...",
  "id": 4187,
  "status": "SENT"
}
```

| Field               | Description                                                       |
| ------------------- | ----------------------------------------------------------------- |
| `messageId`         | Provider message id when available, otherwise the internal id     |
| `providerMessageId` | Provider message id, or `null`                                    |
| `id`                | Omni Plus message record id (use it to find the message in Outbox)|
| `status`            | `SENT`                                                            |

### 4.5 Failure response

```json
{
  "success": false,
  "error": "Template \"order_update\" is not approved (status: PENDING).",
  "status": "FAILED",
  "messageId": "4188"
}
```

Provider failures include a `code` and `providerMessage` when the provider
returns them. Messages held by the provider (for example marketing/quota holds)
return `400` with `"held": true` and are recorded as failed.

---

## 5. Delivery status

Every API send appears in **Outbox** with its full payload and current status.
Delivery/read receipts update the same record as provider webhooks arrive, so
you can reconcile from the dashboard. Message records are also written to the
normal `messages`/`jobs` tables used by the UI.

---

## 6. Errors

Errors are JSON: `{ "success": false, "error": "..." }`.

| HTTP | Meaning                                                                 |
| ---- | ----------------------------------------------------------------------- |
| 400  | Validation error, expired channel, template not approved, template on a QR channel, or message held by provider |
| 401  | Missing or invalid API key                                              |
| 403  | Account not active, API access not enabled on the plan, or no active subscription |
| 404  | Channel or template not found for this account                          |
| 429  | Daily single-message limit reached (`code: "DAILY_LIMIT_REACHED"`)      |
| 500  | Unexpected server error                                                 |
| 502  | Provider rejected the message (network/gateway/provider error)          |

Common `error` values:

- `Missing API key. Send it as: Authorization: Bearer <key>`
- `Invalid API key.`
- `API access is not enabled on this account's plan.`
- `Channel not found.`
- `Channel must be active and authorized.`
- `Channel has expired. Extend it before sending.`
- `Template messages are only supported on Coexistence channels. Use type "text" for QR channels.`
- `Template "..." (...) was not found on this channel.`
- `body is required for text messages.`
- `Daily message limit reached (N).`

---

## 7. Limits and security

- Up to **10 active keys** per account.
- Daily single-message limits are set by your plan and shared with dashboard sends.
- Keys are stored as SHA-256 hashes; the raw key never touches the database.
- Revoking a key or disabling API access on the plan stops existing keys
  immediately (access is re-checked on every request).
- Rotate keys periodically and after any staff change.

---

## 8. Quick reference

```text
GET  /api/v1/channels         → list channels and their ids
POST /api/v1/messages/send    → send template or text
```

Headers for both:

```http
Authorization: Bearer omni_live_...
Content-Type: application/json
```
