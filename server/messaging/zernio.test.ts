import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import crypto from "crypto";

// server/zernio.ts → server/storage.ts → server/db.ts throws at import unless
// DATABASE_URL is set. Set a dummy (the pool is lazy and our tests never query).
process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5432/test";

const { zernioProvider } = await import("./zernio");
const { verifyZernioSignature, maskSecret, testConnection } = await import("../zernio");
const { featureEnabled } = await import("../features");

// The low-level client resolves config from env first; set them so tests never
// touch the database-backed `storage.getSetting` fallback.
beforeEach(() => {
  process.env.ZERNIO_API_KEY = "test-api-key";
  process.env.ZERNIO_BASE_URL = "https://zernio.com/api/v1";
  process.env.ZERNIO_WEBHOOK_SECRET = "test-secret";
});

afterEach(() => {
  delete process.env.ZERNIO_API_KEY;
  delete process.env.ZERNIO_BASE_URL;
  delete process.env.ZERNIO_WEBHOOK_SECRET;
});

// ---------------------------------------------------------------------------
// handleWebhook normalizer
// ---------------------------------------------------------------------------

test("handleWebhook normalizes message.received with routing + interactive fields", async () => {
  const payload = {
    id: "evt_1",
    event: "message.received",
    profiles: [{ id: "p1", externalId: "ch_42" }],
    account: { accountId: "acct_1", id: "acct_1", platform: "whatsapp", username: "+966..." },
    message: {
      id: "m1",
      conversationId: "conv_1",
      platformMessageId: "wamid_1",
      direction: "incoming",
      text: "Hello",
      sender: { id: "966509975433", phoneNumber: "+966509975433" },
      metadata: { interactiveType: "button_reply", interactiveId: "btn_1" },
    },
  };

  const normalized: any = await zernioProvider.handleWebhook(payload);
  assert.equal(normalized.type, "message.received");
  assert.equal(normalized.externalId, "ch_42");
  assert.equal(normalized.accountId, "acct_1");
  assert.equal(normalized.direction, "incoming");
  assert.equal(normalized.standby, false);
  assert.equal(normalized.interactiveType, "button_reply");
  assert.equal(normalized.interactiveId, "btn_1");
});

test("handleWebhook flags standby (Coexistence: another app owns the conversation)", async () => {
  const payload = {
    id: "evt_2",
    event: "message.received",
    profiles: [],
    account: { accountId: "acct_1" },
    message: { direction: "incoming", metadata: { standby: true } },
  };
  const normalized: any = await zernioProvider.handleWebhook(payload);
  assert.equal(normalized.standby, true);
});

test("handleWebhook normalizes message.sent as outgoing with source", async () => {
  const payload = {
    id: "evt_3",
    event: "message.sent",
    profiles: [{ id: "p1", externalId: "ch_42" }],
    account: { accountId: "acct_1" },
    message: { direction: "outgoing", source: "whatsapp_business_app", sentVia: null, platformMessageId: "wamid_2" },
  };
  const normalized: any = await zernioProvider.handleWebhook(payload);
  assert.equal(normalized.type, "message.sent");
  assert.equal(normalized.direction, "outgoing");
});

test("handleWebhook normalizes account.connected and account.disconnected", async () => {
  const connected: any = await zernioProvider.handleWebhook({
    id: "evt_4",
    event: "account.connected",
    profiles: [{ id: "p1", externalId: "ch_7" }],
    account: { accountId: "acct_1", profileId: "p1", platform: "whatsapp", username: "+966" },
  });
  assert.equal(connected.type, "account.connected");
  assert.equal(connected.accountId, "acct_1");
  assert.equal(connected.externalId, "ch_7");

  const disconnected: any = await zernioProvider.handleWebhook({
    id: "evt_5",
    event: "account.disconnected",
    profiles: [{ id: "p1", externalId: "ch_7" }],
    account: { accountId: "acct_1" },
  });
  assert.equal(disconnected.type, "account.disconnected");
});

// ---------------------------------------------------------------------------
// signature verification
// ---------------------------------------------------------------------------

test("verifyZernioSignature accepts a correct HMAC and rejects a bad one", () => {
  const secret = "hunter2";
  const body = Buffer.from('{"event":"message.received"}', "utf8");
  const sig = crypto.createHmac("sha256", secret).update(body).digest("hex");
  assert.equal(verifyZernioSignature(body, sig, secret), true);
  assert.equal(verifyZernioSignature(body, sig, "wrong"), false);
  assert.equal(verifyZernioSignature(body, undefined, secret), false);
  assert.equal(verifyZernioSignature(body, sig, ""), false);
});

// ---------------------------------------------------------------------------
// feature flag resolution
// ---------------------------------------------------------------------------

test("featureEnabled: user override wins, then plan flags, then false", () => {
  assert.equal(featureEnabled({ features: { zernio_coexistence: true } }, { featureFlags: { zernio_coexistence: false } }, "zernio_coexistence"), true);
  assert.equal(featureEnabled({ features: { zernio_coexistence: false } }, { featureFlags: { zernio_coexistence: true } }, "zernio_coexistence"), false);
  assert.equal(featureEnabled(null, { featureFlags: { zernio_coexistence: true } }, "zernio_coexistence"), true);
  assert.equal(featureEnabled(null, { featureFlags: {} }, "zernio_coexistence"), false);
  assert.equal(featureEnabled(null, null, "zernio_coexistence"), false);
});

// ---------------------------------------------------------------------------
// sendMessage (mocked fetch)
// ---------------------------------------------------------------------------

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const channel = { zernioAccountId: "acct_1", whapiChannelToken: null } as any;

test("sendMessage text → POST /v1/inbox/conversations with normalized participantId", async () => {
  let called: { url: string; body: any } | null = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, opts: any) => {
    called = { url: String(url), body: opts?.body ? JSON.parse(opts.body) : undefined };
    return jsonResponse({ id: "conv_1", accountId: "acct_1" });
  }) as typeof fetch;

  try {
    const res = await zernioProvider.sendMessage(channel, "+966 5099 75433", { kind: "text", body: "hi" });
    assert.ok(called);
    assert.ok(called!.url.endsWith("/v1/inbox/conversations"));
    assert.equal(called!.body.participantId, "966509975433");
    assert.equal(called!.body.message, "hi");
    assert.equal(res.id, "conv_1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("sendMessage media → finds conversation then POSTs attachment to it", async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, opts: any) => {
    const u = String(url);
    calls.push(u);
    if (u.includes("/v1/inbox/conversations?")) {
      return jsonResponse({ data: [{ id: "conv_9", participantId: "966509975433" }] });
    }
    if (u.includes("/messages")) {
      const body = opts?.body ? JSON.parse(opts.body) : {};
      assert.equal(body.attachmentUrl, "https://example.com/a.jpg");
      return jsonResponse({ id: "msg_1" });
    }
    return jsonResponse({});
  }) as typeof fetch;

  try {
    await zernioProvider.sendMessage(channel, "966509975433", {
      kind: "media",
      media: "https://example.com/a.jpg",
      mediaType: "Image",
    });
    assert.ok(calls.some((u) => u.includes("/v1/inbox/conversations?accountId=acct_1")));
    assert.ok(calls.some((u) => u.includes("/v1/inbox/conversations/conv_9/messages")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("sendMessage interactive reply buttons → maps to Zernio buttons", async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, opts: any) => {
    const u = String(url);
    calls.push(u);
    if (u.includes("/v1/inbox/conversations?")) {
      return jsonResponse({ data: [{ id: "conv_9", participantId: "966509975433" }] });
    }
    if (u.includes("/messages")) {
      const body = opts?.body ? JSON.parse(opts.body) : {};
      assert.deepEqual(body.buttons, [
        { type: "postback", title: "Yes", payload: "btn_yes" },
        { type: "postback", title: "No", payload: "btn_no" },
      ]);
      return jsonResponse({ id: "msg_2" });
    }
    return jsonResponse({});
  }) as typeof fetch;

  try {
    await zernioProvider.sendMessage(channel, "966509975433", {
      kind: "interactive",
      type: "button",
      body: { text: "Proceed?" },
      action: {
        buttons: [
          { type: "quick_reply", title: "Yes", id: "btn_yes" },
          { type: "quick_reply", title: "No", id: "btn_no" },
        ],
      },
    });
    assert.ok(calls.some((u) => u.includes("/v1/inbox/conversations/conv_9/messages")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// admin settings helpers (GET/PUT/POST /test under the hood)
// ---------------------------------------------------------------------------

test("maskSecret masks an API key and webhook secret for the admin GET response", () => {
  assert.equal(
    maskSecret("sk_2fa048688f0485271681f5199e0a89cace138c94d11cf34a732c5707d5a9ff6a", "sk_"),
    "sk_****...ff6a"
  );
  assert.equal(
    maskSecret("uG/LcYqDz07SsYHJ9fwdYjmAQMeebS5aWugf+h+5kRVzmm/z8GA7zL009mmFxiujC35GztqqSg=="),
    "****...Sg=="
  );
  assert.equal(maskSecret("short"), "****");
  assert.equal(maskSecret(""), "");
  assert.equal(maskSecret(undefined), "");
});

test("testConnection calls GET /v1/me and reports ok/error", async () => {
  const originalFetch = globalThis.fetch;
  let calledUrl = "";

  // ok case
  globalThis.fetch = (async (u: any) => {
    calledUrl = String(u);
    return jsonResponse({ id: "me" });
  }) as typeof fetch;
  try {
    const ok = await testConnection({ apiKey: "k", baseUrl: "https://zernio.com/api/v1" });
    assert.equal(ok.ok, true);
    assert.ok(calledUrl.endsWith("/v1/me"));
  } finally {
    globalThis.fetch = originalFetch;
  }

  // error case (401)
  globalThis.fetch = (async () => jsonResponse({ error: "invalid key" }, 401)) as typeof fetch;
  try {
    const bad = await testConnection({ apiKey: "bad", baseUrl: "https://zernio.com/api/v1" });
    assert.equal(bad.ok, false);
    assert.ok(bad.error);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // no api key
  const none = await testConnection({ apiKey: "", baseUrl: "https://zernio.com/api/v1" });
  assert.equal(none.ok, false);
});
