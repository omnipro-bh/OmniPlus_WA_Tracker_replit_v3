import assert from "node:assert/strict";
import test from "node:test";

import {
  extractInboxContent,
  inboxTimestampDate,
  normalizeInboxPhone,
  secondsToIso,
  toIsoTimestamp,
} from "./inbox-helpers";

test("normalizeInboxPhone extracts digits from private chat ids", () => {
  assert.equal(normalizeInboxPhone("97333123456@s.whatsapp.net"), "97333123456");
  assert.equal(normalizeInboxPhone("+973 3312 3456@s.whatsapp.net"), "97333123456");
  assert.equal(normalizeInboxPhone("97333123456"), "97333123456");
});

test("normalizeInboxPhone rejects groups, channels, broadcasts and junk", () => {
  assert.equal(normalizeInboxPhone("120363000000000000@g.us"), null);
  assert.equal(normalizeInboxPhone("120363000000000000@newsletter"), null);
  assert.equal(normalizeInboxPhone("status@broadcast"), null);
  assert.equal(normalizeInboxPhone("204440644653253@lid"), null);
  assert.equal(normalizeInboxPhone(""), null);
  assert.equal(normalizeInboxPhone(undefined), null);
  assert.equal(normalizeInboxPhone("123"), null);
});

test("extractInboxContent reads text, captions and reply titles", () => {
  assert.deepEqual(extractInboxContent({ type: "text", text: { body: " Hello " } }), {
    content: "Hello",
    messageType: "text",
    caption: null,
    media: null,
  });

  assert.deepEqual(
    extractInboxContent({ type: "image", image: { caption: "Receipt" } }),
    { content: "Receipt", messageType: "image", caption: "Receipt", media: null }
  );

  assert.deepEqual(
    extractInboxContent({
      type: "reply",
      reply: { type: "buttons_reply", buttons_reply: { title: "Confirm" } },
    }),
    { content: "Confirm", messageType: "reply", caption: null, media: null }
  );

  assert.deepEqual(
    extractInboxContent({ type: "document", document: { file_name: "invoice.pdf" } }),
    { content: "[Document] invoice.pdf", messageType: "document", caption: null, media: null }
  );
});

test("extractInboxContent captures media ids, links and captions", () => {
  assert.deepEqual(
    extractInboxContent({
      type: "image",
      image: {
        id: "abc123-1a2b",
        link: "https://gate.whapi.cloud/media/x",
        mime_type: "image/jpeg",
        caption: "Look at this",
      },
    }),
    {
      content: "Look at this",
      messageType: "image",
      caption: "Look at this",
      media: {
        id: "abc123-1a2b",
        url: "https://gate.whapi.cloud/media/x",
        mimeType: "image/jpeg",
        fileName: null,
        caption: "Look at this",
      },
    }
  );

  // Auto-download off: only an id, no caption → placeholder content + media.
  assert.deepEqual(extractInboxContent({ type: "document", document: { id: "doc1-ab" } }), {
    content: "[Document]",
    messageType: "document",
    caption: null,
    media: { id: "doc1-ab", url: null, mimeType: null, fileName: null, caption: null },
  });

  assert.deepEqual(extractInboxContent({ type: "voice", voice: { id: "v1-aa" } }), {
    content: "[Voice message]",
    messageType: "voice",
    caption: null,
    media: { id: "v1-aa", url: null, mimeType: null, fileName: null, caption: null },
  });
});

test("extractInboxContent uses placeholders for media and ignores events", () => {
  assert.deepEqual(extractInboxContent({ type: "voice" }), {
    content: "[Voice message]",
    messageType: "voice",
    caption: null,
    media: null,
  });
  assert.deepEqual(extractInboxContent({ type: "location", location: { latitude: 1.5, longitude: 2.5 } }), {
    content: "[Location] 1.5, 2.5",
    messageType: "location",
    caption: null,
    media: null,
  });

  assert.equal(extractInboxContent({ type: "action", action: { type: "reaction" } }), null);
  assert.equal(extractInboxContent({ type: "system", system: { body: "x" } }), null);
  assert.equal(extractInboxContent({ type: "unknown" }), null);
});

test("inboxTimestampDate converts Unix seconds and falls back safely", () => {
  assert.equal(inboxTimestampDate(1712995245).toISOString(), "2024-04-13T08:00:45.000Z");
  assert.ok(inboxTimestampDate(undefined) instanceof Date);
  assert.ok(inboxTimestampDate("nope") instanceof Date);
  // Millisecond timestamps are tolerated instead of producing a far-future date.
  assert.equal(inboxTimestampDate(1712995245000).toISOString(), "2024-04-13T08:00:45.000Z");
});

test("toIsoTimestamp treats naive SQL timestamps as UTC", () => {
  assert.equal(toIsoTimestamp("2026-12-02 08:11:28"), "2026-12-02T08:11:28.000Z");
  assert.equal(toIsoTimestamp("2026-12-02 08:11:28.766"), "2026-12-02T08:11:28.766Z");
  assert.equal(toIsoTimestamp(new Date("2026-12-02T08:11:28Z")), "2026-12-02T08:11:28.000Z");
  assert.equal(toIsoTimestamp("2026-12-02T08:11:28.000Z"), "2026-12-02T08:11:28.000Z");
  assert.equal(toIsoTimestamp(null), null);
  assert.equal(toIsoTimestamp(""), null);
  assert.equal(toIsoTimestamp("not-a-date"), null);
});

test("secondsToIso converts WHAPI Unix seconds", () => {
  assert.equal(secondsToIso(1796195114), "2026-12-02T07:05:14.000Z");
  assert.equal(secondsToIso(0), null);
  assert.equal(secondsToIso(undefined), null);
  assert.equal(secondsToIso("nope"), null);
});
