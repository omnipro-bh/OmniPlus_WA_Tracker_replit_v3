import assert from "node:assert/strict";
import test from "node:test";

import {
  extractInboxContent,
  extractInboxPayload,
  extractInboxReaction,
  groupChatPhone,
  inboxMessageChatIds,
  inboxTimestampDate,
  normalizeDeviceType,
  normalizeGroupId,
  normalizeGroupParticipants,
  normalizeInboxPhone,
  parseChatFilter,
  parseChatStatus,
  secondsToIso,
  toIsoTimestamp,
} from "./inbox-helpers";

test("normalizeDeviceType maps WHAPI source values to a canonical device", () => {
  assert.equal(normalizeDeviceType("web"), "web");
  assert.equal(normalizeDeviceType("mobile"), "mobile");
  assert.equal(normalizeDeviceType("business_api"), "business_api");
  assert.equal(normalizeDeviceType("unknown"), "unknown");
  // api/system echoes are not the customer's device.
  assert.equal(normalizeDeviceType("api"), null);
  assert.equal(normalizeDeviceType("system"), null);
  assert.equal(normalizeDeviceType(""), null);
  assert.equal(normalizeDeviceType(undefined), null);
});

test("normalizeInboxPhone extracts digits from private chat ids", () => {
  assert.equal(normalizeInboxPhone("97333123456@s.whatsapp.net"), "97333123456");
  assert.equal(normalizeInboxPhone("+973 3312 3456@s.whatsapp.net"), "97333123456");
  assert.equal(normalizeInboxPhone("97333123456"), "97333123456");
});

test("normalizeInboxPhone accepts groups and rejects newsletters, broadcasts and junk", () => {
  assert.equal(normalizeInboxPhone("120363000000000000@g.us"), "120363000000000000");
  assert.equal(normalizeInboxPhone("120363000000000000@newsletter"), null);
  assert.equal(normalizeInboxPhone("status@broadcast"), null);
  assert.equal(normalizeInboxPhone("204440644653253@lid"), null);
  assert.equal(normalizeInboxPhone(""), null);
  assert.equal(normalizeInboxPhone(undefined), null);
  assert.equal(normalizeInboxPhone("123"), null);
});

test("inboxMessageChatIds asks for the phone JID first, then the LID", () => {
  assert.deepEqual(inboxMessageChatIds("97366696076", "268873744044242@lid"), [
    "97366696076@s.whatsapp.net",
    "268873744044242@lid",
  ]);
  // No LID known: only the phone JID.
  assert.deepEqual(inboxMessageChatIds("97366696076"), ["97366696076@s.whatsapp.net"]);
  assert.deepEqual(inboxMessageChatIds("97366696076", null), ["97366696076@s.whatsapp.net"]);
  // Normalize spacing/formatting, and ignore a malformed LID.
  assert.deepEqual(inboxMessageChatIds("+973 6669 6076", " 268873744044242@lid "), [
    "97366696076@s.whatsapp.net",
    "268873744044242@lid",
  ]);
  assert.deepEqual(inboxMessageChatIds("97366696076", "268873744044242"), [
    "97366696076@s.whatsapp.net",
  ]);
  // An empty phone still yields the LID alone, and duplicates are dropped.
  assert.deepEqual(inboxMessageChatIds("", "268873744044242@lid"), ["268873744044242@lid"]);
  assert.deepEqual(inboxMessageChatIds("97366696076", "97366696076@lid"), [
    "97366696076@s.whatsapp.net",
    "97366696076@lid",
  ]);
});

test("extractInboxReaction parses both WHAPI reaction shapes", () => {
  // Current shape: action event targeting a message id.
  assert.deepEqual(
    extractInboxReaction({
      type: "action",
      action: { type: "reaction", target: "ABC123", emoji: "👍" },
    }),
    { targetId: "ABC123", emoji: "👍" }
  );

  // Alternate shape: dedicated reaction event.
  assert.deepEqual(
    extractInboxReaction({ type: "reaction", reaction: { emoji: "❤️", msg_id: "XYZ789" } }),
    { targetId: "XYZ789", emoji: "❤️" }
  );
  assert.deepEqual(
    extractInboxReaction({ type: "reaction", reaction: { text: "😂", message_id: "M1" } }),
    { targetId: "M1", emoji: "😂" }
  );

  // Removing a reaction is still an event for the target message.
  assert.deepEqual(
    extractInboxReaction({
      type: "action",
      action: { type: "reaction", target: "ABC123", emoji: "" },
    }),
    { targetId: "ABC123", emoji: "" }
  );

  // Edits, plain messages and reactions without a target are ignored.
  assert.equal(
    extractInboxReaction({ type: "action", action: { type: "edit", target: "ABC123" } }),
    null
  );
  assert.equal(extractInboxReaction({ type: "text", text: { body: "hi" } }), null);
  assert.equal(extractInboxReaction({ type: "reaction", reaction: { emoji: "👍" } }), null);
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

test("extractInboxContent handles templates, interactive buttons and lists", () => {
  // hsm (template): body text wins.
  assert.deepEqual(
    extractInboxContent({
      type: "hsm",
      hsm: {
        header: { type: "text", text: { body: "order" } },
        body: "Your order 2233 is ready, please send your location for delivery",
      },
    }),
    {
      content: "Your order 2233 is ready, please send your location for delivery",
      messageType: "hsm",
      caption: null,
      media: null,
    }
  );

  // hsm without a body falls back to the header text.
  assert.deepEqual(
    extractInboxContent({ type: "hsm", hsm: { header: { text: { body: "order" } } } }),
    { content: "order", messageType: "hsm", caption: null, media: null }
  );

  // interactive: body text wins.
  assert.deepEqual(
    extractInboxContent({
      type: "interactive",
      interactive: {
        body: "Test me",
        header: "Hello",
        buttons: [{ type: "quick_reply", text: "Hit ", id: "ButtonsV3:32324" }],
      },
    }),
    { content: "Test me", messageType: "interactive", caption: null, media: null }
  );

  // interactive without a body falls back to the button text.
  assert.deepEqual(
    extractInboxContent({
      type: "interactive",
      interactive: {
        buttons: [{ type: "quick_reply", text: "Hit ", id: "x" }],
      },
    }),
    { content: "Hit", messageType: "interactive", caption: null, media: null }
  );

  // list: body text wins.
  assert.deepEqual(
    extractInboxContent({ type: "list", list: { body: "Test me", label: "Hello list" } }),
    { content: "Test me", messageType: "list", caption: null, media: null }
  );

  // list without a body falls back to the label.
  assert.deepEqual(
    extractInboxContent({ type: "list", list: { label: "Hello list" } }),
    { content: "Hello list", messageType: "list", caption: null, media: null }
  );

  // A text body on an outbound echo is still extracted (from_me does not matter).
  assert.deepEqual(
    extractInboxContent({ type: "text", from_me: true, text: { body: "Hi from mobile" } }),
    { content: "Hi from mobile", messageType: "text", caption: null, media: null }
  );
});

test("extractInboxPayload retains header, footer, buttons and sections", () => {
  assert.deepEqual(
    extractInboxPayload({
      type: "interactive",
      interactive: {
        header: "Parent?Teacher Meeting",
        body: "Dear parent…",
        footer: "OMNI School",
        buttons: [
          { type: "quick_reply", text: "Confirm", id: "ButtonsV3:btn1" },
          { type: "quick_reply", text: "Reschedule", id: "ButtonsV3:btn2" },
          { type: "quick_reply", text: "Cancel", id: "ButtonsV3:btn3" },
        ],
      },
    }),
    {
      header: "Parent?Teacher Meeting",
      footer: "OMNI School",
      buttons: [
        { id: "ButtonsV3:btn1", text: "Confirm" },
        { id: "ButtonsV3:btn2", text: "Reschedule" },
        { id: "ButtonsV3:btn3", text: "Cancel" },
      ],
      sections: null,
      quoted: null,
    }
  );

  assert.deepEqual(
    extractInboxPayload({
      type: "hsm",
      hsm: { header: { type: "text", text: { body: "order" } }, body: "Your order 2233 is ready" },
    }),
    { header: "order", footer: null, buttons: null, sections: null, quoted: null }
  );

  assert.deepEqual(
    extractInboxPayload({
      type: "list",
      list: {
        header: "AL FARIS MOTORS",
        body: "Please choose…",
        footer: null,
        sections: [
          {
            title: "MAIN MENU",
            rows: [
              { id: "ListV3:row_service_en", title: "Service Department", description: "Inquiries" },
              { id: "ListV3:row_spare_en", title: "Spare Parts", description: "Order parts" },
            ],
          },
        ],
      },
    }),
    {
      header: "AL FARIS MOTORS",
      footer: null,
      buttons: null,
      sections: [
        {
          title: "MAIN MENU",
          rows: [
            { id: "ListV3:row_service_en", title: "Service Department", description: "Inquiries" },
            { id: "ListV3:row_spare_en", title: "Spare Parts", description: "Order parts" },
          ],
        },
      ],
      quoted: null,
    }
  );

  // Non-rich types have no payload.
  assert.equal(extractInboxPayload({ type: "text", text: { body: "hi" } }), null);
});

test("extractInboxPayload captures quoted replies", () => {
  assert.deepEqual(
    extractInboxPayload({
      type: "reply",
      reply: { type: "buttons_reply", buttons_reply: { title: "Subscribe" } },
      context: {
        quoted_id: "zotd4buagcM9ig",
        quoted_type: "hsm",
        quoted_content: {
          header: { type: "text", text: { body: "Whatsapp Solutions" } },
          body: "Hi, we have provide whatsapp solution",
          footer: "Omni Plus",
        },
      },
    }),
    {
      header: null,
      footer: null,
      buttons: null,
      sections: null,
      quoted: {
        id: "zotd4buagcM9ig",
        type: "hsm",
        text: "Whatsapp Solutions\nHi, we have provide whatsapp solution",
      },
    }
  );

  // A quoted text message previews its body.
  assert.deepEqual(
    extractInboxPayload({
      type: "text",
      text: { body: "please call me" },
      context: { quoted_id: "abc", quoted_type: "text", quoted_content: { text: { body: "hello there" } } },
    }),
    {
      header: null,
      footer: null,
      buttons: null,
      sections: null,
      quoted: { id: "abc", type: "text", text: "hello there" },
    }
  );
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

test("parseChatFilter accepts the sidebar tabs and defaults to all", () => {
  assert.equal(parseChatFilter("all"), "all");
  assert.equal(parseChatFilter("mine"), "mine");
  assert.equal(parseChatFilter("unassigned"), "unassigned");
  assert.equal(parseChatFilter("resolved"), "resolved");
  assert.equal(parseChatFilter("groups"), "groups");
  assert.equal(parseChatFilter(" Groups "), "groups");
  assert.equal(parseChatFilter(" Resolved "), "resolved");
  assert.equal(parseChatFilter("MINE"), "mine");
  assert.equal(parseChatFilter(undefined), "all");
  assert.equal(parseChatFilter(""), "all");
  assert.equal(parseChatFilter("bogus"), "all");
  assert.equal(parseChatFilter(["mine"]), "all");
  assert.equal(parseChatFilter(42), "all");
});

test("parseChatStatus treats only resolved as resolved", () => {
  assert.equal(parseChatStatus("resolved"), "resolved");
  assert.equal(parseChatStatus("RESOLVED"), "resolved");
  assert.equal(parseChatStatus(" open "), "open");
  assert.equal(parseChatStatus(null), "open");
  assert.equal(parseChatStatus(undefined), "open");
  assert.equal(parseChatStatus("weird"), "open");
});

test("normalizeGroupId accepts a JID or bare digits and rejects short junk", () => {
  assert.equal(
    normalizeGroupId("120363000000000000@g.us"),
    "120363000000000000@g.us"
  );
  assert.equal(normalizeGroupId("120363000000000000"), "120363000000000000@g.us");
  assert.equal(normalizeGroupId("+120363000000000000"), "120363000000000000@g.us");
  assert.equal(normalizeGroupId("123"), null);
  assert.equal(normalizeGroupId(""), null);
  assert.equal(normalizeGroupId(undefined), null);
});

test("normalizeGroupParticipants keeps JIDs, cleans phones, dedupes", () => {
  assert.deepEqual(normalizeGroupParticipants(["97333123456"]), ["97333123456"]);
  assert.deepEqual(normalizeGroupParticipants(["+973 3312 3456"]), ["97333123456"]);
  assert.deepEqual(
    normalizeGroupParticipants(["97333123456@s.whatsapp.net"]),
    ["97333123456@s.whatsapp.net"]
  );
  assert.deepEqual(
    normalizeGroupParticipants(["97333123456", "97333123456", "123"]),
    ["97333123456"]
  );
  assert.deepEqual(normalizeGroupParticipants("not an array"), []);
  assert.deepEqual(normalizeGroupParticipants([null, "", "abc"]), []);
});

test("groupChatPhone reduces a group JID to the chat key", () => {
  assert.equal(groupChatPhone("120363000000000000@g.us"), "120363000000000000");
});
