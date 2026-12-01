import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import crypto from "crypto";

// server/waia.ts → server/storage.ts → server/db.ts throws at import unless
// DATABASE_URL is set. Set a dummy (the pool is lazy and our tests never query).
process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5432/test";

const { waiaProvider } = await import("./waia");
const {
  verifyWaiaSignature,
  maskSecret,
  testConnection,
  createOnboardingLink,
  disconnectConnection,
  friendlyError,
  extractFieldErrors,
  templateRejectionReason,
  messageStatusFromWaia,
  messageFailureReason,
  MESSAGE_STATUS_RANK,
  buildMetaHealth,
} = await import("../waia");
const { featureEnabled } = await import("../features");

// The low-level client resolves config from the settings table first, then env;
// set env so tests never depend on the database-backed `storage.getSetting`.
beforeEach(() => {
  process.env.WAIA_API_KEY = "test-api-key";
  process.env.WAIA_BASE_URL = "https://api.waiaconnect.com/v1";
  process.env.WAIA_WEBHOOK_SECRET = "whsec_test";
});

afterEach(() => {
  delete process.env.WAIA_API_KEY;
  delete process.env.WAIA_BASE_URL;
  delete process.env.WAIA_WEBHOOK_SECRET;
});

// ---------------------------------------------------------------------------
// handleWebhook normalizer (WAIA envelope)
// ---------------------------------------------------------------------------

test("handleWebhook normalizes connection.created with connection + externalId", async () => {
  const normalized: any = await waiaProvider.handleWebhook({
    id: "evt_1",
    type: "connection.created",
    version: "1",
    createdAt: "2026-11-29T10:00:00.000Z",
    connection: {
      id: "conn_abc",
      phoneNumber: "+966509975433",
      externalId: "ch_42",
    },
    data: { status: "connected" },
  });

  assert.equal(normalized.event, "connection.created");
  assert.equal(normalized.connectionId, "conn_abc");
  assert.equal(normalized.externalId, "ch_42");
  assert.equal(normalized.test, false);
});

test("handleWebhook normalizes message.received and its reply payload", async () => {
  const normalized: any = await waiaProvider.handleWebhook({
    id: "evt_2",
    type: "message.received",
    connection: { id: "conn_abc", externalId: "ch_42" },
    data: {
      message: { id: "wamid_1", from: "966500000000", type: "text", text: { body: "hi" } },
      contacts: [{ wa_id: "966500000000", profile: { name: "Ana" } }],
      reply: { type: "button_reply", id: "btn_yes", title: "Yes" },
    },
  });

  assert.equal(normalized.event, "message.received");
  assert.equal(normalized.connectionId, "conn_abc");
  assert.equal(normalized.data.message.text.body, "hi");
  assert.equal(normalized.data.reply.id, "btn_yes");
});

test("handleWebhook normalizes message.echo and webhook.test", async () => {
  const echo: any = await waiaProvider.handleWebhook({
    id: "evt_3",
    type: "message.echo",
    connection: { id: "conn_abc", externalId: "ch_42" },
    data: { origin: "device", message: { type: "text", text: { body: "from phone" } } },
  });
  assert.equal(echo.event, "message.echo");
  assert.equal(echo.data.origin, "device");

  const testEvent: any = await waiaProvider.handleWebhook({
    id: "evt_4",
    type: "webhook.test",
    connection: { id: null, externalId: null },
    data: { test: true },
  });
  assert.equal(testEvent.test, true);
});

// ---------------------------------------------------------------------------
// signature verification
// ---------------------------------------------------------------------------

test("verifyWaiaSignature accepts a correct HMAC and rejects bad/stale/missing", () => {
  const secret = "whsec_hunter2";
  const body = Buffer.from('{"type":"connection.created"}', "utf8");
  const ts = String(Math.floor(Date.now() / 1000));
  const sig =
    "sha256=" +
    crypto.createHmac("sha256", secret).update(`${ts}.`).update(body).digest("hex");

  assert.equal(verifyWaiaSignature(body, ts, sig, secret), true);
  assert.equal(verifyWaiaSignature(body, ts, sig, "wrong"), false);
  assert.equal(verifyWaiaSignature(body, ts, undefined, secret), false);
  assert.equal(verifyWaiaSignature(body, ts, sig, ""), false);
  assert.equal(verifyWaiaSignature(undefined, ts, sig, secret), false);
  // Anti-replay: a delivery older than 5 minutes is rejected.
  assert.equal(verifyWaiaSignature(body, String(Number(ts) - 600), sig, secret), false);
});

// ---------------------------------------------------------------------------
// feature flag resolution
// ---------------------------------------------------------------------------

test("featureEnabled: user override wins, then plan flags, then false", () => {
  assert.equal(
    featureEnabled({ features: { coexistence: true } }, { featureFlags: { coexistence: false } }, "coexistence"),
    true
  );
  assert.equal(
    featureEnabled({ features: { coexistence: false } }, { featureFlags: { coexistence: true } }, "coexistence"),
    false
  );
  assert.equal(featureEnabled(null, { featureFlags: { coexistence: true } }, "coexistence"), true);
  assert.equal(featureEnabled(null, { featureFlags: {} }, "coexistence"), false);
  assert.equal(featureEnabled(null, null, "coexistence"), false);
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

const channel = { waiaConnectionId: "conn_1", whapiChannelToken: null } as any;

test("sendMessage text → POST /messages with connectionId + Idempotency-Key", async () => {
  let called: { url: string; body: any; headers: any } | null = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, opts: any) => {
    called = {
      url: String(url),
      body: opts?.body ? JSON.parse(opts.body) : undefined,
      headers: opts?.headers,
    };
    return jsonResponse({ id: "msg_1", status: "queued" });
  }) as typeof fetch;

  try {
    const res = await waiaProvider.sendMessage(channel, "+966 5099 75433", {
      kind: "text",
      body: "hi",
    });
    assert.ok(called);
    assert.ok(called!.url.endsWith("/v1/messages"));
    assert.equal(called!.body.connectionId, "conn_1");
    assert.equal(called!.body.to, "966509975433");
    assert.equal(called!.body.type, "text");
    assert.equal(called!.body.text.body, "hi");
    assert.ok(called!.headers["Idempotency-Key"]);
    assert.equal(res.status, "queued");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("sendMessage media → POST /messages with image link + caption", async () => {
  let body: any = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, opts: any) => {
    body = opts?.body ? JSON.parse(opts.body) : {};
    return jsonResponse({ id: "msg_2" });
  }) as typeof fetch;

  try {
    await waiaProvider.sendMessage(channel, "966509975433", {
      kind: "media",
      media: "https://example.com/a.jpg",
      mediaType: "Image",
      caption: "Product",
    });
    assert.equal(body.type, "image");
    assert.equal(body.image.link, "https://example.com/a.jpg");
    assert.equal(body.image.caption, "Product");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("sendMessage interactive reply buttons → maps to Meta reply buttons", async () => {
  let body: any = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, opts: any) => {
    body = opts?.body ? JSON.parse(opts.body) : {};
    return jsonResponse({ id: "msg_3" });
  }) as typeof fetch;

  try {
    await waiaProvider.sendMessage(channel, "966509975433", {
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
    assert.equal(body.type, "interactive");
    assert.equal(body.interactive.type, "button");
    assert.deepEqual(body.interactive.action.buttons, [
      { type: "reply", reply: { id: "btn_yes", title: "Yes" } },
      { type: "reply", reply: { id: "btn_no", title: "No" } },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("sendTemplate → POST /messages with template name + body params", async () => {
  let body: any = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, opts: any) => {
    body = opts?.body ? JSON.parse(opts.body) : {};
    return jsonResponse({ id: "msg_4" });
  }) as typeof fetch;

  try {
    await waiaProvider.sendTemplate(channel, "966509975433", {
      name: "appointment_reminder",
      language: "en",
      params: ["Ana", "10:30"],
    });
    assert.equal(body.type, "template");
    assert.equal(body.template.name, "appointment_reminder");
    assert.equal(body.template.language, "en");
    assert.deepEqual(body.template.components, [
      {
        type: "body",
        parameters: [
          { type: "text", text: "Ana" },
          { type: "text", text: "10:30" },
        ],
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// onboarding link + admin helpers
// ---------------------------------------------------------------------------

test("createOnboardingLink sends intro=minimal and historyDelivery=true", async () => {
  let body: any = null;
  let url = "";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (u: any, opts: any) => {
    url = String(u);
    body = opts?.body ? JSON.parse(opts.body) : {};
    return jsonResponse({ url: "https://onb.example/c/tok", publicId: "onb_1" });
  }) as typeof fetch;

  try {
    const link = await createOnboardingLink(
      { apiKey: "k", baseUrl: "https://api.waiaconnect.com/v1" },
      {
        label: "Support",
        externalId: "ch_42",
        intro: "minimal",
        historyDelivery: true,
        previousProvider: "unknown",
        signupHelp: "off",
        returnOrigin: "https://wt.omniplus-bh.com",
      }
    );
    assert.ok(url.endsWith("/v1/onboarding-links"));
    assert.equal(body.externalId, "ch_42");
    assert.equal(body.intro, "minimal");
    assert.equal(body.historyDelivery, true);
    assert.equal(body.previousProvider, "unknown");
    assert.equal(body.signupHelp, "off");
    assert.equal(link.publicId, "onb_1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("disconnectConnection calls DELETE /connections/{id}", async () => {
  let called: { url: string; method?: string } | null = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (u: any, opts: any) => {
    called = { url: String(u), method: opts?.method };
    return jsonResponse({ ok: true });
  }) as typeof fetch;

  try {
    await disconnectConnection(
      { apiKey: "k", baseUrl: "https://api.waiaconnect.com/v1" },
      "conn_abc"
    );
    assert.ok(called);
    assert.equal(called!.method, "DELETE");
    assert.ok(called!.url.endsWith("/v1/connections/conn_abc"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("friendlyError maps connection-not-ready errors to an actionable hint", () => {
  const hint = "The connection is not fully ready, please refresh the connection status on the Channels page or reconnect.";
  assert.equal(friendlyError({ code: "CONNECTION_NOT_READY", message: "x" }), hint);
  assert.equal(friendlyError({ message: "This connection has no usable access token yet" }), hint);
  assert.equal(friendlyError({ message: "the number is not connected" }), hint);
  // Unrelated errors pass through the provider message unchanged.
  assert.equal(friendlyError({ message: "TEMPLATE_META_REJECTED" }), "TEMPLATE_META_REJECTED");
  assert.equal(friendlyError({}), "The connection service rejected the request.");
});

test("extractFieldErrors pulls details.errors messages from a pre-check failure", () => {
  const err = {
    message: "The template has 1 error(s); see 'details.errors'. Nothing was sent to Meta.",
    code: "TEMPLATE_PRECHECK_FAILED",
    data: {
      error: {
        code: "TEMPLATE_PRECHECK_FAILED",
        message: "The template has 1 error(s); see 'details.errors'.",
        details: {
          errors: [
            { field: "body.examples", code: "TPL_VAR_NO_EXAMPLE", message: "Variable 1 needs an example" },
          ],
        },
      },
    },
  };
  assert.deepEqual(extractFieldErrors(err), ["Variable 1 needs an example"]);
  // Fall back to details.issues and string items.
  const err2 = { data: { details: { issues: ["Button text is required", { field: "buttons.0.text" }] } } };
  assert.deepEqual(extractFieldErrors(err2), ["Button text is required", "buttons.0.text"]);
  assert.deepEqual(extractFieldErrors({ data: {} }), []);
});

test("templateRejectionReason only returns a reason for genuine rejections", () => {
  // PENDING ("in review") with WAIA's placeholder rejection object → no reason.
  const pending = { status: "PENDING", rejection: { code: "NONE", text: "No specific reason was given by Meta.", raw: "NONE" } };
  assert.equal(templateRejectionReason(pending), null);
  // APPROVED → no reason.
  const approved = { status: "APPROVED", rejection: null };
  assert.equal(templateRejectionReason(approved), null);
  // REJECTED → reason returned.
  const rejected = { status: "REJECTED", rejection: { code: "INVALID_FORMAT", text: "Format is wrong" } };
  assert.equal(templateRejectionReason(rejected), "Format is wrong");
  // A non-"NONE" code even without a REJECTED status → still a rejection.
  const rejectedByCode = { status: "PENDING", rejection: { code: "INVALID_FORMAT", text: "Format is wrong" } };
  assert.equal(templateRejectionReason(rejectedByCode), "Format is wrong");
});

test("messageStatusFromWaia maps provider statuses and rejects unknown ones", () => {
  assert.equal(messageStatusFromWaia("sent"), "SENT");
  assert.equal(messageStatusFromWaia("DELIVERED"), "DELIVERED");
  assert.equal(messageStatusFromWaia("read"), "READ");
  assert.equal(messageStatusFromWaia("failed"), "FAILED");
  // WAIA `held` is terminal (marketing hold) — it must not stay "SENT".
  assert.equal(messageStatusFromWaia("held"), "FAILED");
  assert.equal(messageStatusFromWaia("processing"), null);
  assert.equal(messageStatusFromWaia(""), null);
});

test("MESSAGE_STATUS_RANK never lets a late status move a message backwards", () => {
  assert.ok(MESSAGE_STATUS_RANK.SENT < MESSAGE_STATUS_RANK.DELIVERED);
  assert.ok(MESSAGE_STATUS_RANK.DELIVERED < MESSAGE_STATUS_RANK.FAILED);
  assert.ok(MESSAGE_STATUS_RANK.FAILED < MESSAGE_STATUS_RANK.READ);
  assert.ok(MESSAGE_STATUS_RANK.REPLIED >= MESSAGE_STATUS_RANK.READ);
});

test("messageFailureReason surfaces the provider's specific reason", () => {
  // explanation (0.57.0) wins and the stable code is appended.
  const explained = {
    status: "failed",
    failureCode: "META_PAYMENT_METHOD",
    explanation: { title: "Payment method problem", detail: "Meta could not charge the card", action: "Update it in Meta Business Manager" },
  };
  const reason = messageFailureReason(explained);
  assert.match(reason, /Payment method problem/);
  assert.match(reason, /Meta could not charge the card/);
  assert.match(reason, /META_PAYMENT_METHOD/);
  assert.match(reason, /Action: Update it in Meta Business Manager/);

  // Meta's errors[] as a fallback.
  assert.match(
    messageFailureReason({ status: "failed", errors: [{ code: 131026, title: "Message undeliverable" }] }),
    /Message undeliverable/
  );

  // held carries heldUntil.
  const held = messageFailureReason({ status: "held", lastErrorCode: "RECIPIENT_MARKETING_LIMIT", heldUntil: "2026-12-01T00:00:00.000Z" });
  assert.match(held, /RECIPIENT_MARKETING_LIMIT/);
  assert.match(held, /Held until 2026-12-01/);

  // Nothing useful → generic text, never an empty string.
  assert.equal(messageFailureReason({}), "The message was rejected by the provider.");
});

test("buildMetaHealth normalizes quality, limit, verification, name and links", () => {
  const sendingStatus = {
    sendingStatus: {
      connectionStatus: "connected",
      canSend: "limited",
      canSendReason: "meta_health",
      qualityRating: "GREEN",
      messagingLimit: { tier: "TIER_250", dailyLimit: 250 },
      businessVerification: { status: "pending", raw: "pending" },
      nameStatus: "AVAILABLE_WITHOUT_REVIEW",
      accountReviewStatus: "APPROVED",
      payment: { status: "missing", owner: null, recentRejection: { code: 131042, since: "2026-11-30T16:51:40.000Z" } },
      reasonCodes: [131042, 141010],
      readAt: "2026-12-01T06:30:04.000Z",
      businessPortfolio: { id: "2362057041195173" },
      links: {
        paymentSettings: "https://business.facebook.com/billing_hub/payment_settings?business_id=2362057041195173",
        businessVerification: "https://business.facebook.com/settings/security?business_id=2362057041195173",
      },
    },
  };
  const connection = {
    connection: {
      nameStatus: "AVAILABLE_WITHOUT_REVIEW",
      displayNameApprovalPending: false,
      qualityRating: "GREEN",
      wabaId: "1850730686237632",
    },
  };

  const h = buildMetaHealth(sendingStatus, connection);
  assert.equal(h.qualityLabel, "High");
  assert.equal(h.qualityTone, "success");
  assert.equal(h.messagingLimit.tier, "TIER_250");
  assert.equal(h.messagingLimit.dailyLimit, 250);
  assert.equal(h.messagingLimit.label, "250 / day");
  assert.equal(h.businessVerification.label, "In review");
  assert.equal(h.businessVerification.tone, "warning");
  assert.equal(h.displayName.label, "Ready (no review)");
  assert.equal(h.displayName.tone, "success");
  assert.equal(h.payment.label, "Missing");
  assert.equal(h.payment.tone, "error");
  assert.equal(h.wabaId, "1850730686237632");
  assert.match(h.links.paymentSettings, /business_id=2362057041195173/);
  assert.match(h.links.businessVerification, /business_id=2362057041195173/);
  assert.match(h.links.templates, /waba_id=1850730686237632/);
  assert.equal(h.links.numbers, "https://business.facebook.com/wa/manage/phone-numbers");
});

test("buildMetaHealth maps quality tones and falls back for missing limits/links", () => {
  const yellow = buildMetaHealth({ qualityRating: "YELLOW", messagingLimit: { tier: "TIER_1K", dailyLimit: "unknown" } }, null);
  assert.equal(yellow.qualityLabel, "Medium");
  assert.equal(yellow.qualityTone, "warning");
  // dailyLimit unknown → derive from the tier.
  assert.equal(yellow.messagingLimit.dailyLimit, 1000);
  assert.equal(yellow.messagingLimit.label, "1,000 / day");

  const red = buildMetaHealth({ qualityRating: "RED", messagingLimit: { tier: "TIER_UNLIMITED", dailyLimit: "unlimited" } }, null);
  assert.equal(red.qualityLabel, "Low");
  assert.equal(red.qualityTone, "error");
  assert.equal(red.messagingLimit.label, "Unlimited");

  const unknown = buildMetaHealth({}, null);
  assert.equal(unknown.qualityLabel, "Unknown");
  assert.equal(unknown.qualityTone, "muted");
  assert.equal(unknown.messagingLimit.label, "Unknown");
  assert.equal(unknown.businessVerification.label, "Unknown");
  assert.equal(unknown.displayName.label, "Unknown");
  // Fallback links still work without a business id.
  assert.equal(unknown.links.paymentSettings, "https://business.facebook.com/billing_hub/payment_settings");
});

test("buildMetaHealth treats displayNameApprovalPending as in review and DECLINED as rejected", () => {
  const pending = buildMetaHealth({}, { connection: { nameStatus: "APPROVED", displayNameApprovalPending: true } });
  assert.equal(pending.displayName.label, "In review");
  assert.equal(pending.displayName.tone, "warning");

  const declined = buildMetaHealth({}, { connection: { nameStatus: "DECLINED", displayNameApprovalPending: false } });
  assert.equal(declined.displayName.label, "Rejected");
  assert.equal(declined.displayName.tone, "error");

  const approved = buildMetaHealth({}, { connection: { nameStatus: "APPROVED", displayNameApprovalPending: false } });
  assert.equal(approved.displayName.label, "Approved");
  assert.equal(approved.displayName.tone, "success");
});

test("maskSecret masks an API key and webhook secret for the admin GET response", () => {  assert.equal(maskSecret("wc_live_abcdefghijklmnopqrstuvwxyz1234", "wc_"), "wc_****...1234");
  assert.equal(maskSecret("whsec_abcdefghijklmnopqrstuvwxyz", "whsec_"), "whsec_****...wxyz");
  assert.equal(maskSecret("short"), "****");
  assert.equal(maskSecret(""), "");
  assert.equal(maskSecret(undefined), "");
});

test("testConnection calls GET /connections and reports ok/error", async () => {
  const originalFetch = globalThis.fetch;
  let calledUrl = "";

  globalThis.fetch = (async (u: any) => {
    calledUrl = String(u);
    return jsonResponse({ connections: [] });
  }) as typeof fetch;
  try {
    const ok = await testConnection({ apiKey: "k", baseUrl: "https://api.waiaconnect.com/v1" });
    assert.equal(ok.ok, true);
    assert.ok(calledUrl.endsWith("/v1/connections"));
  } finally {
    globalThis.fetch = originalFetch;
  }

  globalThis.fetch = (async () => jsonResponse({ error: "invalid key" }, 401)) as typeof fetch;
  try {
    const bad = await testConnection({ apiKey: "bad", baseUrl: "https://api.waiaconnect.com/v1" });
    assert.equal(bad.ok, false);
    assert.ok(bad.error);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const none = await testConnection({ apiKey: "", baseUrl: "https://api.waiaconnect.com/v1" });
  assert.equal(none.ok, false);
});
