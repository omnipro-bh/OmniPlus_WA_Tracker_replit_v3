# Inbox, Contacts, and Phonebook Scale Changes

Date: 2027-01-02

This document covers the pagination changes, the query/index work behind them,
the synthetic benchmark run at the prospective client's scale, and the WHAPI
media-retention and bulk-history-sync constraints. The benchmark used only a
separate synthetic database (`instapod_bench`); production data was not used,
modified, or migrated for the benchmark.

---

## 1. API contract

### 1.1 `GET /api/chats`

Session-authenticated conversation list. Pagination is offset-based and the
ordering is deterministic:

```sql
pinned DESC,
COALESCE(last_message_at, ...) DESC NULLS LAST,
channel_id ASC,
contact_phone ASC
```

Query parameters:

| Parameter | Type | Default | Notes |
| --- | --- | --- | --- |
| `channelId` | integer | all channels | Optional channel filter. |
| `filter` | string | `all` | `all`, `unread`, `mine`, `unassigned`, `resolved`, `groups`, `chatbot`. Unknown values fall back to `all`. |
| `departmentId` | integer | none | Routing filter. |
| `branchId` | integer | none | Expands the branch hierarchy. |
| `search` | string | none | Command search; supports free text and `label:`, `agent:` (`agent:me`), `message:`, `name:` prefixes. Values are parameterized; quotes keep multi-word values together. |
| `scope` | string | none | `scope=full` returns open, resolved, and group conversations from one query; still paginated. |
| `limit` | integer | `50` | Clamped to `1..200`. |
| `offset` | integer | `0` | Non-negative; invalid values become `0`. |

Response (counts shown are illustrative; the benchmark seed has 5,100 open
1:1 chats, 81 groups, and 3,235 resolved chats):

```json
{
  "chats": [],
  "filter": "all",
  "counts": {
    "all": 5100,
    "unread": 512,
    "mine": 0,
    "unassigned": 0,
    "resolved": 3235,
    "groups": 81,
    "chatbot": 120
  },
  "unreadTotal": 512,
  "identityId": 1,
  "limit": 50,
  "offset": 0,
  "hasMore": true,
  "nextOffset": 50
}
```

- `counts` is computed across every matching conversation, not just the loaded
  page, so tab badges remain accurate while the list is paginated. Counts are
  computed for every tab even when a single tab filter is requested.
- `unreadTotal` is the global distinct-unread-chat badge across allowed
  channels (not channel-scoped).
- `hasMore` is true when the server fetched `limit + 1` rows; `nextOffset` is
  `offset + chats.length` when `hasMore` is true, otherwise `null`.
- The UI uses a `useInfiniteQuery` keyed by channel, filter, routing filters and
  search, requests 50 rows per page, deduplicates by `channelId` +
  `contactPhone`, and exposes **Load more** at the bottom of the conversation
  list. A snapshot keeps the open conversation header available when a tab or
  filter change removes that chat from the loaded page.

Related endpoints:

- `GET /api/chats/:contactPhone/messages` keeps its existing `limit` (default
  50, max 1000) + `hasMore` windowing. Opening a chat marks its inbound
  messages read and triggers a fire-and-forget profile refresh.
- `GET /api/inbox/activity?cursor=...` returns up to 25 inbound messages newer
  than the cursor plus `unreadTotal`. It seeds the cursor on the first call so
  the client does not toast the backlog.

### 1.2 `GET /api/chat-contacts`

Paginated CRM contact directory backed by `chat_contacts`.

| Parameter | Default | Notes |
| --- | --- | --- |
| `limit` | `100` | Max `200`. |
| `offset` | `0` | Non-negative. |
| `search` | none | Case-insensitive contains on `contact_phone` or `contact_name`. |
| `channelId` | all | Optional channel filter. |

Ordering: `COALESCE(last_message_at, created_at) DESC NULLS LAST, id DESC`.

Response fields: `contacts`, `total`, `limit`, `offset`, `hasMore`,
`nextOffset`. The UI uses `useInfiniteQuery` (100/page), debounces search by
300 ms, and shows **Load more**.

### 1.3 Phonebooks

- `GET /api/phonebooks` returns the user's phonebooks. `contactCount` is
  computed for all returned phonebooks in one grouped SQL query instead of one
  query per phonebook or by loading every contact.
- `GET /api/phonebooks/:id` returns the phonebook plus `contactCount` only; it
  no longer embeds the full contact list.
- `GET /api/phonebooks/:id/contacts` is paginated and searchable:

| Parameter | Default | Notes |
| --- | --- | --- |
| `limit` | `100` | Max `200`. |
| `offset` | `0` | Non-negative. |
| `search` | none | Case-insensitive contains on `phone` or `name`; wildcard characters `%`/`_`/`\` are escaped. |

Ordering: `created_at DESC NULLS LAST, id DESC`.

Response fields: `contacts`, `total`, `limit`, `offset`, `hasMore`,
`nextOffset`. The UI uses `useInfiniteQuery` (100/page), server-side search
debounced by 300 ms, and **Load more**.

Full-contact helpers (`getContactsForPhonebook`) remain for routes that
genuinely need the whole set: template column mapping, CSV import/export, and
campaign recipient resolution.

---

## 2. Query and index design

### 2.1 Baseline problem

The 239,783-message benchmark exposed two separate bottlenecks:

1. `chat_messages` had no index matching the Inbox access patterns, so the last
   message, last real (non-note/non-call) message, unread aggregate, and
   activity lookups each scanned and sorted the table.
2. The `last`, `bot_last`, and `unread` CTEs were not marked materialized.
   PostgreSQL inlined them into the `FULL OUTER JOIN`, re-running the sort and
   aggregate per conversation. The `EXPLAIN ANALYZE` of the list query took
   **34.6 s** and used **2,806,117 temporary read/write pages** for external
   sorting.

### 2.2 Materialized CTEs

Both `loadChatCounts` and `loadDbConversations` in `server/inbox.ts` now declare:

```sql
WITH last AS MATERIALIZED (...),
     bot_last AS MATERIALIZED (...),
     unread AS MATERIALIZED (...)
```

Each CTE runs exactly once and the joined rows stay in memory for the page
query. After materialization + indexes, the list query `EXPLAIN ANALYZE` ran in
**~136-141 ms**, with no external sort:

| Subquery | Plan/timing |
| --- | --- |
| List query total | ~136-141 ms (was 34.6 s) |
| `last` CTE | ~71 ms |
| `bot_last` CTE | ~29 ms, index-only scan |
| `unread` CTE | ~1.4 ms, index-only scan |

### 2.3 Indexes added in `shared/schema.ts`

All five are additive and drizzle-kit exports them as:

```sql
CREATE INDEX chat_messages_thread_idx
  ON chat_messages (user_id, channel_id, contact_phone, created_at DESC, id DESC);

CREATE INDEX chat_messages_activity_idx
  ON chat_messages (user_id, created_at DESC, id DESC)
  WHERE direction = 'in';

CREATE INDEX chat_messages_unread_idx
  ON chat_messages (user_id, channel_id, contact_phone)
  WHERE direction = 'in' AND read_at IS NULL;

CREATE INDEX chat_messages_bot_last_idx
  ON chat_messages (user_id, channel_id, contact_phone, created_at DESC, id DESC, sender)
  WHERE COALESCE(is_private, false) = false
    AND COALESCE(message_type, '') NOT IN ('call', 'note');

CREATE INDEX phonebook_contacts_phonebook_idx
  ON phonebook_contacts (phonebook_id, created_at DESC, id DESC);
```

Notes:

- `thread_idx` serves the per-chat last-message lookup and per-chat message
  pagination, and provides the contact/time ordering for `last`.
- `activity_idx` matches `/api/inbox/activity` (newest inbound rows).
- `unread_idx` serves the per-chat unread aggregate and the distinct-unread
  badge as index-only scans (the aggregate only needs indexed columns).
- `bot_last_idx` matches the `bot_last` predicate exactly. If the query
  predicate and partial-index predicate drift apart, PostgreSQL stops using the
  index; keep them in sync when changing notes/call filtering.
- `phonebook_idx` supports phonebook contacts ordered by `created_at DESC, id
  DESC` and the grouped phonebook contact count.
- `created_at DESC` in PostgreSQL defaults to `NULLS FIRST`. The Drizzle schema
  uses `.desc().nullsFirst()` so the generated DDL is identical to the queried
  order. `npx drizzle-kit export --dialect postgresql --schema shared/schema.ts`
  was used to verify the five definitions match the benchmark database.

Production schema changes arrive through the normal push-triggered
`npm run db:push`; the indexes are additive so the currently running build
ignores them until restart.

---

## 3. Benchmark

### 3.1 Isolation and dataset

- Host: InstaPods container `omniplus-wa-tracker-replit-v3`.
- Database: `instapod_bench` (separate PostgreSQL database on the same
  instance). Production `instapod` was only read for verification counts and
  was not written to during benchmarking.
- Server: the real API route stack (`registerRoutes`) running in a minimal
  Express process on `127.0.0.1:4599`, with `SESSION_SECRET=bench-secret`,
  `NODE_ENV=test`, dummy PayPal settings, and the production uploads path as a
  read-only fixture. No production sync jobs or WHAPI calls were triggered
  (benchmark channel token is `NULL`).
- All data is synthetic. No live WhatsApp/WHAPI messages were sent, received,
  or imported.

Seeded dataset matches the prospective client's scale:

| Entity | Count |
| --- | ---: |
| Channels | 1 (`ACTIVE`, `AUTHORIZED`, no token) |
| Owner + agents | 1 + 9; all agents `chat_scope='all'` so every request exercises worst-case visibility |
| `chat_contacts` | 8,416 (5,100 open 1:1 + 81 open groups = 5,181 open; 3,235 resolved) |
| `chat_messages` | 239,783 |
| Media messages | 13,391 |
| Unread inbound messages | 17,724 |
| Phonebooks | 1 |
| Phonebook contacts | 8,416 |

Message distribution: 10 hot open chats with 3,000 messages each (30,000);
5,090 remaining open chats with ~34 messages each (175,000); 81 open groups
with ~123 each (10,000); 3,235 resolved chats with ~7.7 each (24,783). Minimum
7 messages per chat, maximum 3,000, average 28.49 messages/chat, zero chats over
the 10,000-message sync cap.

### 3.2 Load test methodology

`bench-runner.mjs` drives the production polling cadence against the real
authenticated routes:

- 9 agents (signed session tokens with `sessionVersion: 0`), all active.
- `/api/chats?channelId=1&filter=all&limit=50&offset=0` every 5 s per agent
  (9 requests / 5 s = 1.8 rps).
- `/api/inbox/activity` every 4 s per agent (2.25 rps), advancing each agent's
  cursor from the previous response.
- `/api/chats/:phone/messages?channelId=1&limit=50` every 3 s per agent
  (3.0 rps), rotating hot and normal open chats.
- Total target: **7.05 rps** of synthetic UI polling.
- Closed-loop: each agent has at most one in-flight request and waits for the
  response before scheduling its next interval. When the server keeps up the
  cadence is exact; when it is slower the test measures saturation without
  unbounded request pile-up.
- 45 s measurement window after a 1 s ramp; the first 2 cold-start samples per
  endpoint are excluded from percentile reporting (issued/measured/errors are
  still reported). Baseline `/api/chats` was run for 20 s with 1 chat agent
  because each request took ~19 s; starting 9 chat agents would only have piled
  up concurrent expensive queries. Activity and messages used all 9 agents in
  both runs. The final run used all 9 agents for all endpoints.

### 3.3 Results: baseline vs after

Baseline was captured before the new indexes and materialized CTEs. The after
run (`results-after-final.json`) includes the five indexes, materialized CTEs,
and pagination endpoints.

#### `/api/chats` (page 0, 50 rows)

| Metric | Baseline | After |
| --- | ---: | ---: |
| Chat agents | 1 | 9 |
| Requests issued / measured | 2 / 2 | 81 / 79 |
| Errors | 0 | 0 |
| Achieved rate | 0.05 rps | 1.77 rps |
| Mean | 18,984.95 ms | **120.12 ms** |
| p50 | 18,679.04 ms | **116.60 ms** |
| p95 | 19,290.86 ms | **164.56 ms** |
| p99 / max | 19,290.86 ms | **181.33 ms** |

#### `/api/inbox/activity` (cursor poll)

| Metric | Baseline | After |
| --- | ---: | ---: |
| Requests issued / measured | 44 / 44 | 100 / 98 |
| Errors | 0 | 0 |
| Achieved rate | 2.21 rps | 2.19 rps |
| Mean | 53.09 ms | **10.87 ms** |
| p50 | 51.25 ms | **9.29 ms** |
| p95 | 66.78 ms | **19.18 ms** |
| max | 95.14 ms | **32.73 ms** |

#### `/api/chats/:phone/messages` (limit 50)

| Metric | Baseline | After |
| --- | ---: | ---: |
| Requests issued / measured | 57 / 57 | 132 / 130 |
| Errors | 0 | 0 |
| Achieved rate | 2.85 rps | 2.89 rps |
| Mean | 8.30 ms | **5.48 ms** |
| p50 | 5.27 ms | **3.92 ms** |
| p95 | 30.43 ms | **10.07 ms** |
| p99 / max | 54.22 ms | 17.13 / 61.01 ms |

#### Combined load

| Metric | Baseline (20 s, 1 chat agent) | After final (45 s, 9 chat agents) |
| --- | ---: | ---: |
| Requests issued / measured | 103 / 103 | 313 / 307 |
| Errors | 0 | 0 |
| Achieved rate | 2.71 rps | **6.83 rps** (target 7.05) |
| Mean | 395.91 ms | **36.70 ms** |
| p50 | 15.55 ms | **8.79 ms** |
| p95 | 59.76 ms | **120.99 ms** |
| p99 | 18,679.04 ms | **164.56 ms** |
| Wall time | 37.97 s | 44.97 s |

The final run sustained 6.83 of the 7.05 target rps (96.9%) while every
endpoint remained under 182 ms at p99, with zero errors. The mean `/api/chats`
latency dropped by ~158x (18.98 s -> 120 ms). Activity and message polling also
improved because the new indexes removed full scans/sorts.

#### Page and filter probes (after indexes)

Single authenticated requests against the same server:

| Request | Time |
| --- | ---: |
| `/api/chats?channelId=1&limit=50&offset=0` (cold) | 171.8 ms (earlier probe 156.5 ms) |
| `/api/chats?channelId=1&limit=50&offset=0` (warm) | ~120 ms |
| `/api/chats?channelId=1&limit=50&offset=5000` | 120.8 ms |
| `/api/chats?channelId=1&filter=unread&limit=50&offset=0` | 122.1 ms |
| `/api/chats?channelId=1&filter=chatbot&limit=50&offset=0` | 119.6 ms |
| `/api/chats?channelId=1&search=Bench&limit=50&offset=0` | 116.1 ms |

Deep offset, filters, and search all stay near the first-page cost.

#### Contacts and phonebook micro-benchmark

Each endpoint: 2 warm-ups then 12 sequential requests as one agent.

| Endpoint | Baseline mean / p95 | After mean / p95 |
| --- | ---: | ---: |
| `/api/chat-contacts?limit=100&offset=0` | 5.17 / 7.98 ms | 5.80 / 9.32 ms |
| `/api/chat-contacts?limit=100&offset=4000` | 5.06 / 5.65 ms | 6.11 / 12.07 ms |
| `/api/chat-contacts?limit=100&offset=0&search=Bench Contact 8` | 9.19 / 10.09 ms | 9.64 / 10.97 ms |
| `/api/phonebooks` | 1.44 / 1.75 ms | 1.54 / 1.85 ms |
| `/api/phonebooks/1` | 1.51 / 2.61 ms | 1.67 / 2.06 ms |
| `/api/phonebooks/1/contacts?limit=100&offset=0` | 3.78 / 4.03 ms | **2.46 / 2.99 ms** |
| `/api/phonebooks/1/contacts?limit=100&offset=4000` | 4.78 / 6.17 ms | **2.76 / 3.36 ms** |
| `/api/phonebooks/1/contacts?limit=100&offset=0&search=Ahmed` | 9.00 / 21.69 ms | **7.98 / 8.22 ms** |

These endpoints were already single-digit milliseconds; the important result is
that page 40 of 8,416 contacts costs the same as page 0 and search stays under
11 ms. Differences of 1-2 ms are local noise.

### 3.4 Caveats

- Single container, shared PostgreSQL instance, one Node process; numbers
  reflect local loopback HTTP + DB time, not internet latency or WHAPI
  round-trip.
- The load test models UI polling only. It does not include sends, incoming
  webhooks, campaign traffic, or media downloads (media is proxied to WHAPI and
  depends on the external gateway).
- Counts/search still aggregate the full matching set on every `/api/chats`
  request; if tenants grow far beyond ~240k messages or add many channels, the
  next optimization is caching or maintaining the tab counts incrementally.
- Offset pagination can shift rows when chats change between pages; the client
  deduplicates by channel + phone and refreshes pages every 5 s, so occasional
  overlap is expected and harmless. Cursor pagination is the follow-up if that
  becomes noisy.

---

## 4. WHAPI media retention (30 days)

### 4.1 Provider behavior

From WHAPI's documented file-expiration behavior:

- Media files are stored for **30 days after they are saved**, then deleted.
  The channel also keeps messages in an operational cache, but media files are
  separate.
- **Auto Download on:** WHAPI stores incoming and outgoing media of the
  selected types when they pass through the channel.
- **Auto Download off:** WHAPI stores a file only when it is uploaded through
  the API or retrieved through the API (get media or its link). Receiving a
  `MediaID` in a webhook does not by itself save the file.
- Direct file links expire with the stored file.

### 4.2 What the app does today

- WHAPI messages store `media_id` (and metadata) in `chat_messages`.
  `GET /api/media/:mediaId?channelId=...` authenticates the tenant, validates
  the media id, and streams the upstream WHAPI media through the server. It
  does **not** persist a local copy.
- The proxy forwards `Content-Type` and sets `Cache-Control: private,
  max-age=3600`. If WHAPI answers `404`, the API returns `404` with
  `{ "error": "Media not found or expired" }`. Other upstream failures return
  `502` with a retry message.
- Local uploads and template media use `local-...` ids. They live under
  `UPLOADS_DIR` (currently `/home/instapod/app-data/uploads`, outside the
  checkout) and are served from disk. `media_uploads.expiresAt` is set to
  `now + 30 days` for these rows, matching the retention horizon comment; the
  file itself remains on disk until deleted.
- Optional cleanup `CLEANUP_OLD_MEDIA=false` is off by default. If set to
  `true`, the daily 03:00 job deletes local upload files older than 30 days;
  deleted files are unrecoverable while database rows still point at them.
- Existing history may contain remote media that is already older than 30 days
  or was never downloaded while Auto Download was off. Those attachments can
  return `404 Media not found or expired`; message rows and captions remain.

### 4.3 Impact for the client's 8,416-chat history

- The message history can be synced completely, but **remote media older than
  30 days is not guaranteed to be recoverable from WHAPI**. If the client needs
  old attachments, capture media during/after sync while it is still retained
  (or turn on Auto Download and persist copies locally/object storage). Do not
  enable `CLEANUP_OLD_MEDIA` unless the client deliberately wants 30-day local
  retention.
- Even with Auto Download on, a message received more than 30 days ago whose
  media was not copied by this app will 404 through the proxy. Calling the
  proxy while the file is still within 30 days does cause WHAPI to serve (and,
  when Auto Download is off, save) it, but relying on users opening every old
  chat is not an archival strategy.
- Media storage/egress is separate from the database benchmark; media proxy
  latency and WHAPI object storage costs should be sized separately.

---

## 5. Bulk history sync plan and estimate

### 5.1 Current sync behavior

Constants in `server/inbox-sync.ts`:

| Setting | Value |
| --- | --- |
| Periodic sync interval | 10 minutes |
| First run after boot | 30 seconds |
| `CHAT_PAGE_SIZE` | 100 |
| `CHATS_PER_RUN` (periodic) | 30 |
| `MESSAGES_PER_CHAT` (page size) | 100 |
| `MAX_HISTORY_PAGES` | 100 (10,000-message cap per JID walk) |
| `FIRST_SYNC_LOOKBACK_SECONDS` | 30 days |
| `SYNC_OVERLAP_SECONDS` | 60 |
| `PROFILES_PER_RUN` (periodic) | 5 |
| Profile TTL | 24 hours |

- Periodic `syncChannelHistory` runs every 10 minutes, refreshes the chat list
  (`GET /chats?count=100` + `GET /contacts?count=200`), then syncs at most 30
  chats (never-synced first, then longest-waiting). It also refreshes up to 5
  stale contact profiles per channel run. Steady-state messages use
  `time_from` = newest stored message minus 60 seconds, or `now - 30 days` for a
  chat with no stored history, capped at 100 pages.
- Manual **full sync** is `POST /api/chats/sync` `{ "channelId": id }`. It
  returns `202` immediately with `{ success: true, job }`; progress is polled
  via `GET /api/chats/sync/:jobId` (session user must own the job). A second
  request while a job is running for the same channel returns the running job
  instead of starting another. Job records are in-memory, kept for 1 hour
  after completion, and are lost on process restart.
- `startFullChannelSync`:
  1. `POST /contacts/sync` (best effort);
  2. chat-list refresh (`GET /chats?count=100`, `GET /contacts?count=200`,
     group metadata backfill via `GET /groups/{gid}` where missing/stale);
  3. `GET /settings` to report `full_history`;
  4. selects every `chat_contacts` row for the channel, newest activity first,
     and runs `syncChatMessages(..., { full: true })` **serially**, one chat at
     a time.
- Each full chat walk:
  - Uses `@g.us` for groups and `@s.whatsapp.net` for private chats.
  - Requests `/messages/list/{jid}?count=100&offset=0,100,...` until
    `offset >= total`, a short page, or the 10,000-message cap.
  - For private chats, also handles LID-migrated chats: if `whapi_lid` is
    unknown, calls `GET /contacts/{phone}` to resolve it, persists the LID, and
    walks `<lid>@lid` when present. If the phone JID and LID JID both need
    walking, both are walked. A failed LID lookup leaves the chat unstamped so
    it is retried later; per-chat errors are recorded in `job.failures` and the
    job continues with the next chat.
  - Stamps `history_synced_at` only after a definitive walk.
- The manual full sync does **not** call the periodic profile-refresh loop,
  and `server/whapi.ts` has no built-in retry or rate limiter around these
  requests; failures bubble up to the per-chat catch block.

### 5.2 Request-count estimate for 8,416 chats

Using the synthetic dataset's message distribution:

- Chats: 8,416 = 8,335 private + 81 groups.
- One `/messages/list` walk per chat: **8,787 page requests** minimum
  (`sum(ceil(max(1, messages) / 100))`: 8,625 private pages + 162 group pages).
- First full backfill LID lookups: every private chat with no stored LID pays
  one `GET /contacts/{phone}`. In the synthetic seed all 8,335 private chats
  lack a LID, so **up to 8,335 lookup requests**. (Production chats that
  already have `whapi_lid` or are groups skip this.)
- Resolved-LID second walk: each resolved LID pays at least one additional
  `/messages/list/<lid>@lid` request. If every private chat resolves a LID with
  no/one-page history, that adds **8,335 pages**; if every LID mirrors the full
  private history, it adds up to **8,625 pages**.
- Initial chat-list/contact overhead: 1 `POST /contacts/sync`, 1 `GET /chats`,
  1 `GET /contacts`, 1 `GET /settings`, plus up to one `GET /groups/{gid}` per
  group missing fresh metadata (up to 81 here). Call this ~4-85 requests,
  negligible against the thousands below.

Total request scenarios:

| Scenario | Requests |
| --- | ---: |
| No LID resolves (8,787 pages + 8,335 lookups) | **17,122** |
| All LIDs resolve, minimal one-page LID walk (8,787 first pages + 8,335 LID pages + 8,335 lookups) | **25,457** |
| All LIDs resolve and mirror full private history (8,787 first walks + 8,625 LID pages + 8,335 lookups) | **25,747** |

### 5.3 Manual full-sync duration

Current manual full sync is serial: one request in flight, so wall time is
approximately `request count / achievable request rate`. The provider/network
latency and DB upsert work determine the achieved rate; the table is a
sensitivity analysis, not a provider quota claim.

| Requests | @ 1 req/s | @ 2 req/s | @ 5 req/s | @ 10 req/s |
| ---: | ---: | ---: | ---: | ---: |
| 17,122 (no LID) | 4 h 45 m | 2 h 23 m | 57 m | 29 m |
| 25,457 (all LIDs, minimal LID walk) | 7 h 04 m | 3 h 32 m | 1 h 25 m | 42 m |
| 25,747 (all LIDs, mirrored) | 7 h 09 m | 3 h 35 m | 1 h 26 m | 43 m |

At an assumed 100-200 ms per provider call sequentially (5-10 req/s ceiling)
the full walk is already 42-86 minutes even before retries, 429 pauses, and
DB work. At 1-2 req/s (cautious pacing for a single WhatsApp channel) expect
**2.4-7.2 hours** for this dataset. This also assumes the server stays up for
the whole run (in-memory job; a restart loses progress) and that the channel's
provider plan/rate limit permits the request volume.

### 5.4 WHAPI rate limits and plan constraints

- WHAPI does not publish a strict per-minute request quota for paid channels;
  a 429 response is possible under throttling, and aggressive history pulls
  risk WhatsApp anti-spam/account restrictions. Treat 429s as backoff signals,
  not as a fixed known ceiling.
- Sandbox/trial limits documented by WHAPI are far below this migration:
  1,000 API requests/month, 150 messages/day, 5 active conversations/month,
  30 number checks/day. `GET /contacts/{id}/profile` is metered and can return
  402 on the trial plan. This sync must run on a paid channel with sufficient
  quota/active conversations.
- The current code does not add an internal rate limiter or retry loop; a
  failed request is recorded as a chat error/failure and the serial job moves
  on. Run the full sync manually with monitoring, or add throttling/backoff
  before starting a 25k-request walk.

### 5.5 Recommended bulk-sync plan

1. **Prepare provider settings and quota.** Use a paid channel; enable
   `full_history` and (if old media is needed) Auto Download; confirm the
   account's request/conversation quota and whether `/contacts` and
   `/contacts/{id}` are available. Note that the chat-list refresh in the
   current full sync uses a single `GET /chats?count=100` and `GET /contacts?
   count=200`; the walk itself covers the 8,416 existing `chat_contacts` rows,
   so for a fresh database first import/populate the full contact/chat list.
2. **Schedule and supervise.** Run during off-hours and avoid other bulk
   sends/syncs. Keep the Node process alive; if the process restarts, the
   in-memory job is gone and the operator must restart the full sync (chats
   already stamped with `history_synced_at` will still be re-walked because
   `full: true` explicitly re-walks every chat). Watch `job.errors`,
   `job.failures`, 429/402 responses, and provider dashboard usage.
3. **Prefer a throttled, resumable batch.** For production, add exponential
   backoff with jitter for 429/5xx, a modest concurrency/rate cap (start 1-2
   req/s, raise only while error-free), and persist the job/cursor so a
   restart resumes where it stopped. Order by recent/open chats first (5,181
   open chats) so agents see recent conversations immediately, then backfill
   the 3,235 resolved chats. A straightforward interim option is to run the
   per-chat `POST /api/chats/:phone/sync` in small batches with pauses, or rely
   on the periodic job's 30-chats-per-10-minutes cadence for slow drip
   (8,416 chats / 30 per run ≈ 281 runs ≈ 46.8 hours, not counting LID/secondary
   walks and profiles).
4. **Capture media before it expires.** If the client needs attachments beyond
   30 days, add eager media archival (download/persist when messages arrive or
   during sync) and keep `CLEANUP_OLD_MEDIA=false`; otherwise accept 404s for
   expired attachments.
5. **Verify.** After completion, compare stored chat/message/media counts and
   per-chat status/failures; spot-check LID-migrated chats (empty phone JID
   with history under `<lid>@lid`), groups, and `missingHistory` chats where
   WHAPI had no cached history. Confirm background periodic sync stays healthy
   after the full walk (it resumes the 30-chats/run, `time_from`-based
   steady-state mode).
