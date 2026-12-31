import { test } from "node:test";
import assert from "node:assert";

// server/whapi.ts → server/storage.ts → server/db.ts throws at import unless
// DATABASE_URL is set. Set a dummy (the pool is lazy and these tests never query).
process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5432/test";

const { whapiProvider } = await import("./whapi");
const { buildVcard } = await import("../whapi");

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const channel = { whapiChannelToken: "test-token" } as any;

async function captureSend(
  message: Parameters<typeof whapiProvider.sendMessage>[2],
  to = "97333123456"
): Promise<{ url: string; body: any; headers: any }> {
  let called: { url: string; body: any; headers: any } | null = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, opts: any) => {
    called = {
      url: String(url),
      body: opts?.body ? JSON.parse(opts.body) : undefined,
      headers: opts?.headers,
    };
    return jsonResponse({ sent: true, message: { id: "msg_1" } });
  }) as typeof fetch;

  try {
    await whapiProvider.sendMessage(channel, to, message);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.ok(called);
  return called!;
}

test("whapi poll → POST /messages/poll with title + options", async () => {
  const called = await captureSend({
    kind: "poll",
    title: "Lunch?",
    options: ["Yes", "No"],
    count: 1,
  });
  assert.ok(called.url.endsWith("/messages/poll"));
  assert.equal(called.headers.Authorization, "Bearer test-token");
  assert.deepEqual(called.body, {
    to: "97333123456",
    title: "Lunch?",
    options: ["Yes", "No"],
    count: 1,
  });
});

test("whapi event → POST /messages/event with schedule + location", async () => {
  const called = await captureSend({
    kind: "event",
    title: "Kickoff",
    description: "Project kickoff",
    startTime: 1767225600,
    endTime: 1767229200,
    locationName: "HQ",
    locationAddress: "Road 1",
    degreesLatitude: 26.2,
    degreesLongitude: 50.5,
  });
  assert.ok(called.url.endsWith("/messages/event"));
  assert.equal(called.body.title, "Kickoff");
  assert.equal(called.body.startTime, 1767225600);
  assert.equal(called.body.endTime, 1767229200);
  assert.equal(called.body.locationName, "HQ");
  assert.equal(called.body.degreesLatitude, 26.2);
});

test("whapi location → POST /messages/location with coordinates", async () => {
  const called = await captureSend({
    kind: "location",
    latitude: 26.2,
    longitude: 50.5,
    name: "HQ",
  });
  assert.ok(called.url.endsWith("/messages/location"));
  assert.equal(called.body.latitude, 26.2);
  assert.equal(called.body.longitude, 50.5);
  assert.equal(called.body.name, "HQ");
});

test("whapi video media → POST /messages/video", async () => {
  const called = await captureSend({
    kind: "media",
    media: "data:video/mp4;base64,AAAA",
    caption: "clip",
    mediaType: "Video",
  });
  assert.ok(called.url.endsWith("/messages/video"));
  assert.equal(called.body.media, "data:video/mp4;base64,AAAA");
  assert.equal(called.body.caption, "clip");
});

test("whapi audio media → POST /messages/audio", async () => {
  const called = await captureSend({
    kind: "media",
    media: "data:audio/mpeg;base64,AAAA",
    mediaType: "Audio",
  });
  assert.ok(called.url.endsWith("/messages/audio"));
  assert.equal(called.body.media, "data:audio/mpeg;base64,AAAA");
});

test("whapi sticker media → POST /messages/sticker", async () => {
  const called = await captureSend({
    kind: "media",
    media: "data:image/webp;base64,AAAA",
    mediaType: "Sticker",
  });
  assert.ok(called.url.endsWith("/messages/sticker"));
});

test("buildVcard escapes the name and fills waid with digits", () => {
  const vcard = buildVcard("Sara\nAli", "00973 3312 3456");
  assert.ok(vcard.startsWith("BEGIN:VCARD"));
  assert.ok(vcard.endsWith("END:VCARD"));
  assert.ok(vcard.includes("FN:Sara Ali"));
  assert.ok(vcard.includes("waid=0097333123456"));
});

test("whapi contact → POST /messages/contact with a vCard", async () => {
  const called = await captureSend({
    kind: "contact",
    name: "Sara Ali",
    phone: "+97333123456",
    vcard: "BEGIN:VCARD\nEND:VCARD",
  });
  assert.ok(called.url.endsWith("/messages/contact"));
  assert.equal(called.body.to, "97333123456");
  assert.equal(called.body.name, "Sara Ali");
  assert.equal(called.body.vcard, "BEGIN:VCARD\nEND:VCARD");
});

test("whapi product → POST /business/products/{id} with recipient", async () => {
  const called = await captureSend({
    kind: "product",
    productId: "p1",
    catalogId: "cat-1",
  });
  assert.ok(called.url.endsWith("/business/products/p1"));
  assert.equal(called.url.startsWith("https://gate.whapi.cloud/"), true);
  assert.equal(called.headers.Authorization, "Bearer test-token");
  assert.deepEqual(called.body, {
    to: "97333123456",
    catalog_id: "cat-1",
  });
});

test("whapi adapter preserves @g.us group JIDs across every send kind", async () => {
  const group = "120363040833382310@g.us";
  const messages: Array<Parameters<typeof whapiProvider.sendMessage>[2]> = [
    { kind: "text", body: "hello group" },
    {
      kind: "interactive",
      type: "button",
      body: { text: "choose" },
      action: { buttons: [{ type: "quick_reply", title: "OK", id: "ok" }] },
    },
    { kind: "media", media: "data:image/png;base64,AAAA", caption: "pic", mediaType: "Image" },
    { kind: "location", latitude: 26.2, longitude: 50.5, name: "HQ" },
    { kind: "poll", title: "Lunch?", options: ["Yes", "No"], count: 1 },
    { kind: "event", title: "Meeting", startTime: 1767225600 },
    { kind: "contact", name: "Sara", phone: "+97333123456" },
    { kind: "product", productId: "p1", catalogId: "cat-1" },
    {
      kind: "carousel",
      body: { text: "cards" },
      cards: [
        {
          id: "c1",
          media: { media: "https://example.invalid/1.png" },
          text: "card",
          buttons: [{ type: "quick_reply", title: "OK", id: "ok" }],
        },
      ],
    },
  ];

  for (const message of messages) {
    const called = await captureSend(message, group);
    assert.equal(called.body.to, group, `to preserved for kind=${message.kind}`);
  }
});
