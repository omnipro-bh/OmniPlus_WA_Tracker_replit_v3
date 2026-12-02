import assert from "node:assert/strict";
import test from "node:test";

import {
  extractInboxContent,
  inboxTimestampDate,
  mergeWhapiChats,
  normalizeInboxPhone,
  secondsToIso,
  toIsoTimestamp,
  type InboxConversation,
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
  });

  assert.deepEqual(
    extractInboxContent({ type: "image", image: { caption: "Receipt" } }),
    { content: "Receipt", messageType: "image" }
  );

  assert.deepEqual(
    extractInboxContent({
      type: "reply",
      reply: { type: "buttons_reply", buttons_reply: { title: "Confirm" } },
    }),
    { content: "Confirm", messageType: "reply" }
  );

  assert.deepEqual(
    extractInboxContent({ type: "document", document: { file_name: "invoice.pdf" } }),
    { content: "[Document] invoice.pdf", messageType: "document" }
  );
});

test("extractInboxContent uses placeholders for media and ignores events", () => {
  assert.deepEqual(extractInboxContent({ type: "voice" }), {
    content: "[Voice message]",
    messageType: "voice",
  });
  assert.deepEqual(extractInboxContent({ type: "location", location: { latitude: 1.5, longitude: 2.5 } }), {
    content: "[Location] 1.5, 2.5",
    messageType: "location",
  });

  assert.equal(extractInboxContent({ type: "action", action: { type: "reaction" } }), null);
  assert.equal(extractInboxContent({ type: "system", system: { body: "x" } }), null);
  assert.equal(extractInboxContent({ type: "unknown" }), null);
});

test("inboxTimestampDate converts Unix seconds and falls back safely", () => {
  assert.equal(inboxTimestampDate(1712995245).toISOString(), "2024-04-13T08:00:45.000Z");
  assert.ok(inboxTimestampDate(undefined) instanceof Date);
  assert.ok(inboxTimestampDate("nope") instanceof Date);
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

const baseConversation: InboxConversation = {
  channelId: 3,
  channelLabel: "Demo",
  contactPhone: "97334357210",
  contactName: "Farah",
  lastMessage: "Sure",
  lastDirection: "in",
  lastMessageAt: "2026-12-02T08:11:54.000Z",
  unreadCount: 2,
};

test("mergeWhapiChats adds WHAPI-only contacts and skips groups", () => {
  const merged = mergeWhapiChats([], [
    {
      id: "97339116526@s.whatsapp.net",
      name: "Ali",
      timestamp: 1796187920,
      last_message: { type: "text", timestamp: 1796187920, text: { body: "Hello" }, from_me: false },
    },
    { id: "120363040833382310@g.us", name: "Group", timestamp: 1796195118 },
    { id: "204440644653253@lid", name: "LID chat" },
  ], { id: 3, label: "Demo" });

  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0], {
    channelId: 3,
    channelLabel: "Demo",
    contactPhone: "97339116526",
    contactName: "Ali",
    lastMessage: "Hello",
    lastDirection: "in",
    lastMessageAt: "2026-12-02T05:05:20.000Z",
    unreadCount: 0,
  });
});

test("mergeWhapiChats keeps DB unread counts and newer DB previews", () => {
  const merged = mergeWhapiChats([baseConversation], [
    {
      id: "97334357210@s.whatsapp.net",
      timestamp: 1796195000,
      last_message: { type: "text", timestamp: 1796195000, text: { body: "Older" }, from_me: true },
    },
    {
      id: "97334357210@s.whatsapp.net",
      timestamp: 1796199999,
      last_message: { type: "text", timestamp: 1796199999, text: { body: "Newer" }, from_me: true },
    },
  ], { id: 3, label: "Demo" });

  assert.equal(merged.length, 1);
  assert.equal(merged[0].unreadCount, 2);
  assert.equal(merged[0].contactName, "Farah");
  assert.equal(merged[0].lastMessage, "Newer");
  assert.equal(merged[0].lastDirection, "out");
  assert.equal(merged[0].lastMessageAt, "2026-12-02T08:26:39.000Z");
});

test("mergeWhapiChats sorts newest first and keeps null timestamps last", () => {
  const merged = mergeWhapiChats(
    [baseConversation],
    [
      {
        id: "97311111111@s.whatsapp.net",
        last_message: { type: "text", timestamp: 1796199999, text: { body: "Latest" } },
      },
      { id: "97322222222@s.whatsapp.net" },
    ],
    { id: 3, label: "Demo" }
  );

  assert.deepEqual(
    merged.map((conversation) => conversation.contactPhone),
    ["97311111111", "97334357210", "97322222222"]
  );
  assert.equal(merged[2].lastMessage, "");
  assert.equal(merged[2].lastMessageAt, null);
});
