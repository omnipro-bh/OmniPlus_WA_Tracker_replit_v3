import assert from "node:assert/strict";
import test from "node:test";

import {
  contactProfileLookupId,
  buildGroupMember,
  extractInboxCall,
  extractInboxContent,
  extractInboxEventEdit,
  extractInboxEventResponse,
  extractInboxEventUpdate,
  extractInboxPayload,
  extractInboxPollUpdate,
  extractInboxReaction,
  inboxSendRecipient,
  isGroupChatId,
  isGroupChatPhone,
  isRawContactName,
  mergeProfileFields,
  normalizePollPayload,
  groupChatPhone,
  groupMemberPhone,
  hasInboxSearch,
  inboxMessageChatIds,
  inboxTimestampDate,
  normalizeDeviceType,
  normalizeEventResponses,
  normalizeGroupId,
  normalizeGroupParticipants,
  normalizeInboxPhone,
  parseChatFilter,
  parseChatStatus,
  parseInboxSearch,
  parseVcard,
  secondsToIso,
  sortGroupMembers,
  toIsoTimestamp,
  EMPTY_INBOX_SEARCH,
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
  // Unknown types are no longer dropped: the thread keeps a visible marker.
  assert.deepEqual(extractInboxContent({ type: "unknown" }), {
    content: "[Unsupported message]",
    messageType: "unknown",
    caption: null,
    media: null,
  });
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
  assert.equal(parseChatFilter("unread"), "unread");
  assert.equal(parseChatFilter(" Unread "), "unread");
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

test("parseInboxSearch splits command prefixes out of free text", () => {
  assert.deepEqual(parseInboxSearch(""), EMPTY_INBOX_SEARCH);
  assert.deepEqual(parseInboxSearch("   "), EMPTY_INBOX_SEARCH);
  assert.deepEqual(parseInboxSearch(undefined), EMPTY_INBOX_SEARCH);
  assert.deepEqual(parseInboxSearch(42), EMPTY_INBOX_SEARCH);

  // Bare text is the contact name/phone bucket.
  assert.deepEqual(parseInboxSearch("Ahmed"), {
    ...EMPTY_INBOX_SEARCH,
    text: "Ahmed",
  });
  assert.deepEqual(parseInboxSearch("  Ahmed   Ali  "), {
    ...EMPTY_INBOX_SEARCH,
    text: "Ahmed Ali",
  });

  // One prefix per field, case-insensitive prefix, value keeps its case.
  assert.equal(parseInboxSearch("label:VIP").label, "VIP");
  assert.equal(parseInboxSearch("LABEL:vip").label, "vip");
  assert.equal(parseInboxSearch("agent:John").agent, "John");
  assert.equal(parseInboxSearch("message:invoice").message, "invoice");
  assert.equal(parseInboxSearch("name:Ahmed").name, "Ahmed");

  // Mixed tokens, in any order, leaving free text behind.
  const mixed = parseInboxSearch("Ahmed label:VIP agent:me");
  assert.equal(mixed.text, "Ahmed");
  assert.equal(mixed.label, "VIP");
  assert.equal(mixed.agent, "me");
  assert.equal(mixed.message, null);

  // Repeated prefixes join with a space rather than overwriting.
  assert.equal(parseInboxSearch("label:VIP label:Payday").label, "VIP Payday");
  assert.equal(parseInboxSearch("message:in message:voice").message, "in voice");

  // Quotes keep a phrase together.
  assert.equal(parseInboxSearch('label:"VIP customers"').label, "VIP customers");
  assert.deepEqual(parseInboxSearch('name:"Ahmed Ali"'), {
    ...EMPTY_INBOX_SEARCH,
    name: "Ahmed Ali",
  });

  // Unknown prefixes, an empty value, and URLs stay free text.
  assert.equal(parseInboxSearch("status:open").text, "status:open");
  assert.equal(parseInboxSearch("label:").text, "label:");
  assert.equal(parseInboxSearch("10:30").text, "10:30");
  assert.equal(parseInboxSearch("https://x.test/a").text, "https://x.test/a");
});

test("hasInboxSearch is true only when a field carries a term", () => {
  assert.equal(hasInboxSearch(EMPTY_INBOX_SEARCH), false);
  assert.equal(hasInboxSearch(parseInboxSearch("   ")), false);
  assert.equal(hasInboxSearch(parseInboxSearch("Ahmed")), true);
  assert.equal(hasInboxSearch(parseInboxSearch("label:VIP")), true);
  assert.equal(hasInboxSearch(parseInboxSearch("agent:me")), true);
  assert.equal(hasInboxSearch(parseInboxSearch("message:invoice")), true);
  assert.equal(hasInboxSearch(parseInboxSearch("name:Ahmed")), true);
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

test("groupMemberPhone returns digits for phone JIDs, null otherwise", () => {
  assert.equal(groupMemberPhone("97333123456@s.whatsapp.net"), "97333123456");
  assert.equal(groupMemberPhone("97333123456@c.us"), "97333123456");
  assert.equal(groupMemberPhone("120363000000000000@g.us"), null);
  assert.equal(groupMemberPhone("1234567890123@lid"), null);
  assert.equal(groupMemberPhone(""), null);
});

test("buildGroupMember prefers the gateway name, then the saved contact name", () => {
  assert.deepEqual(
    buildGroupMember({ id: "97333123456@s.whatsapp.net", name: "Sara", isAdmin: true }),
    { id: "97333123456@s.whatsapp.net", name: "Sara", phone: "97333123456", isAdmin: true, role: "admin" }
  );
  assert.deepEqual(
    buildGroupMember(
      { id: "97333123456@s.whatsapp.net", name: null, isAdmin: false },
      "MOHAMMAD SHAHJAMAL AZAD"
    ),
    { id: "97333123456@s.whatsapp.net", name: "MOHAMMAD SHAHJAMAL AZAD", phone: "97333123456", isAdmin: false, role: "member" }
  );
  assert.deepEqual(
    buildGroupMember({ id: "1234567890123@lid", name: null, isAdmin: false }),
    { id: "1234567890123@lid", name: null, phone: null, isAdmin: false, role: "member" }
  );
});

test("sortGroupMembers lists admins first, then by label", () => {
  const members = [
    buildGroupMember({ id: "3@s.whatsapp.net", name: "Zara", isAdmin: false }),
    buildGroupMember({ id: "1@s.whatsapp.net", name: "Adam", isAdmin: true }),
    buildGroupMember({ id: "2@s.whatsapp.net", name: "Bilal", isAdmin: false }),
  ];
  const sorted = sortGroupMembers(members).map((member) => member.name);
  assert.deepEqual(sorted, ["Adam", "Bilal", "Zara"]);
});

const VCARD_SARA = [
  "BEGIN:VCARD",
  "VERSION:3.0",
  "N:;Sara Ali;;;",
  "FN:Sara Ali",
  "TEL;type=CELL;type=VOICE;waid=97333123456:+97333123456",
  "END:VCARD",
].join("\n");

test("parseVcard reads the display name and the number", () => {
  assert.deepEqual(parseVcard(VCARD_SARA), { name: "Sara Ali", phone: "97333123456" });

  // RFC 6350 folding: a continuation line starts with a space.
  assert.deepEqual(parseVcard("BEGIN:VCARD\nVERSION:3.0\nFN:Long\n Name\nEND:VCARD"), {
    name: "LongName",
    phone: "",
  });

  // Number-only card: the number becomes the display name.
  assert.deepEqual(parseVcard("BEGIN:VCARD\nTEL;TYPE=CELL:+973 3312 3456\nEND:VCARD"), {
    name: "+97333123456",
    phone: "97333123456",
  });

  assert.equal(parseVcard(""), null);
  assert.equal(parseVcard(undefined), null);
  assert.equal(parseVcard("not a card"), null);
});

test("every WhatsApp message type keeps a row (only reactions/system are dropped)", () => {
  const types = [
    "text",
    "markdown",
    "image",
    "video",
    "gif",
    "audio",
    "voice",
    "short",
    "documentWithCaption",
    "link_preview",
    "location",
    "live_location",
    "contact",
    "contact_list",
    "sticker",
    "group_invite",
    "newsletter_invite",
    "admin_invite",
    "product",
    "catalog",
    "template",
    "interactive",
    "interactive_response",
    "reply",
    "poll",
    "quiz",
    "question",
    "hsm",
    "order",
    "story",
    "event",
    "buttons",
    "list",
    "pin",
    "carousel",
    "album",
    "unknown",
  ];
  for (const type of types) {
    assert.notEqual(extractInboxContent({ type }), null, `dropped type: ${type}`);
  }
  assert.equal(extractInboxContent({ type: "action" }), null);
  assert.equal(extractInboxContent({ type: "system" }), null);
});

test("extractInboxContent reads markdown, interactive responses and call text", () => {
  assert.deepEqual(extractInboxContent({ type: "markdown", markdown: { body: " *hi* " } }), {
    content: "*hi*",
    messageType: "markdown",
    caption: null,
    media: null,
  });
  assert.deepEqual(
    extractInboxContent({ type: "interactive_response", interactive_response: { body: "Yes" } }),
    { content: "Yes", messageType: "interactive_response", caption: null, media: null }
  );
  assert.deepEqual(extractInboxContent({ type: "call", call: { body: "Missed voice call" } }), {
    content: "Missed voice call",
    messageType: "call",
    caption: null,
    media: null,
  });
});

test("extractInboxCall maps terminal calls.post states and drops intermediates", () => {
  // Missed voice call.
  assert.deepEqual(
    extractInboxCall({
      id: "ED3D9B4864F90327F10D24BAEED6CFB9",
      status: "missed",
      video_call: false,
      group_call: false,
      offline_call: false,
      timestamp: 1713792461000,
    }),
    {
      content: "Missed call",
      call: {
        status: "missed",
        videoCall: false,
        groupCall: false,
        offlineCall: false,
        timestamp: 1713792461000,
      },
    }
  );

  // Missed video call.
  assert.deepEqual(
    extractInboxCall({
      id: "5FC111DE89BCE0BD3401A2718382B314",
      status: "missed",
      video_call: true,
      group_call: false,
      offline_call: false,
      timestamp: 1713792526000,
    })?.content,
    "Video call (missed)"
  );

  // Answered call.
  assert.deepEqual(
    extractInboxCall({
      id: "9A8D1BC9430628934B085167CC0AF026",
      status: "answered",
      video_call: false,
      group_call: false,
      offline_call: false,
      timestamp: 1713792568000,
    })?.content,
    "Incoming call (answered)"
  );

  // Intermediate states are not stored.
  assert.equal(extractInboxCall({ status: "initiated" }), null);
  assert.equal(extractInboxCall({ status: "ringing" }), null);
  assert.equal(extractInboxCall(null), null);
  assert.equal(extractInboxCall({ status: "ended" }), null);
});

test("extractInboxPayload keeps location and live location cards", () => {
  assert.deepEqual(
    extractInboxPayload({
      type: "location",
      location: {
        latitude: 26.22,
        longitude: 50.58,
        name: "Office",
        address: "Road 1",
        url: "https://maps.google.com/x",
      },
    }),
    {
      header: null,
      footer: null,
      buttons: null,
      sections: null,
      quoted: null,
      location: {
        latitude: 26.22,
        longitude: 50.58,
        name: "Office",
        address: "Road 1",
        url: "https://maps.google.com/x",
      },
    }
  );

  assert.deepEqual(
    extractInboxPayload({
      type: "live_location",
      live_location: { latitude: 1, longitude: 2, caption: "On my way", accuracy: 15 },
    }),
    {
      header: null,
      footer: null,
      buttons: null,
      sections: null,
      quoted: null,
      liveLocation: {
        latitude: 1,
        longitude: 2,
        caption: "On my way",
        accuracy: 15,
        sequenceNumber: null,
      },
    }
  );

  // An incomplete location has nothing useful to render.
  assert.equal(extractInboxPayload({ type: "location", location: { latitude: 1 } }), null);
});

test("extractInboxPayload keeps poll options and result counts", () => {
  assert.deepEqual(
    extractInboxPayload({
      type: "poll",
      poll: {
        title: "Lunch?",
        options: ["Pizza", "Sushi"],
        results: [
          { id: "a", name: "Pizza", count: 3 },
          { id: "b", name: "Sushi", count: 1 },
        ],
        total: 4,
        vote_limit: 0,
      },
    }),
    {
      header: null,
      footer: null,
      buttons: null,
      sections: null,
      quoted: null,
      poll: {
        question: "Lunch?",
        options: ["Pizza", "Sushi"],
        counts: [3, 1],
        total: 4,
        endTime: null,
        multiSelect: true,
        closed: false,
        correctAnswer: null,
      },
    }
  );

  // Without results the counts default to zero and the total is derived.
  const bare = extractInboxPayload({
    type: "quiz",
    quiz: { title: "2+2", options: ["3", "4"], correct_answer: "4" },
  });
  assert.deepEqual(bare?.poll, {
    question: "2+2",
    options: ["3", "4"],
    counts: [0, 0],
    total: 0,
    endTime: null,
    multiSelect: false,
    closed: false,
    correctAnswer: "4",
  });
});

test("extractInboxPollUpdate reads the updated result counts from a messages.patch entry", () => {
  assert.deepEqual(
    extractInboxPollUpdate({
      id: "patch-1",
      after_update: {
        id: "POLL_MSG_ID",
        type: "poll",
        poll: {
          title: "Lunch?",
          options: ["Pizza", "Sushi"],
          results: [
            { id: "a", name: "Pizza", count: 3 },
            { id: "b", name: "Sushi", count: 1 },
          ],
          total: 4,
        },
      },
    }),
    {
      targetId: "POLL_MSG_ID",
      poll: {
        question: "Lunch?",
        options: ["Pizza", "Sushi"],
        counts: [3, 1],
        total: 4,
        endTime: null,
        multiSelect: false,
        closed: false,
        correctAnswer: null,
      },
    }
  );
});

test("extractInboxPollUpdate ignores non-poll updates and polls without options", () => {
  // A reaction/event patch must not be misread as a poll update.
  assert.equal(
    extractInboxPollUpdate({ id: "x", after_update: { type: "action" } }),
    null
  );
  assert.equal(
    extractInboxPollUpdate({ id: "x", after_update: { type: "poll", poll: { title: "No opts" } } }),
    null
  );
});

test("normalizePollPayload returns null for a malformed poll", () => {
  assert.equal(normalizePollPayload(null), null);
  assert.equal(normalizePollPayload(undefined), null);
  assert.equal(normalizePollPayload({ options: [] }), null);
});

test("extractInboxPayload parses contact and contact-list cards", () => {
  assert.deepEqual(
    extractInboxPayload({ type: "contact", contact: { name: "Sara Ali", vcard: VCARD_SARA } }),
    {
      header: null,
      footer: null,
      buttons: null,
      sections: null,
      quoted: null,
      contact: { name: "Sara Ali", phone: "97333123456" },
    }
  );

  const list = extractInboxPayload({
    type: "contact_list",
    contact_list: { list: [{ name: "Sara Ali", vcard: VCARD_SARA }] },
  });
  assert.deepEqual(list?.contacts, [{ name: "Sara Ali", phone: "97333123456" }]);
});

test("extractInboxPayload keeps event, product, catalog and order cards", () => {
  const event = extractInboxPayload({
    type: "event",
    event: {
      name: "Kickoff",
      description: "Q1 planning",
      start: 1796800000,
      join_link: "https://call.whatsapp.com/x",
      is_canceled: false,
    },
  });
  assert.deepEqual(event?.event, {
    title: "Kickoff",
    description: "Q1 planning",
    startTime: 1796800000,
    endTime: null,
    locationName: null,
    locationAddress: null,
    joinLink: "https://call.whatsapp.com/x",
    isCanceled: false,
    responses: null,
  });

  const product = extractInboxPayload({
    type: "product",
    product: { catalog_id: { id: "cat-1" }, product_id: "sku-9" },
  });
  assert.deepEqual(product?.product, { catalogId: "cat-1", productId: "sku-9" });

  const catalog = extractInboxPayload({
    type: "catalog",
    catalog: { title: "My shop", body: "Browse", url: "https://wa.me/c/1" },
  });
  assert.deepEqual(catalog?.catalog, {
    title: "My shop",
    body: "Browse",
    url: "https://wa.me/c/1",
  });

  const order = extractInboxPayload({
    type: "order",
    order: {
      order_id: "o-1",
      title: "Cart",
      currency: "BHD",
      total_price: 12.5,
      item_count: 3,
      status: "new",
    },
  });
  assert.deepEqual(order?.order, {
    orderId: "o-1",
    title: "Cart",
    currency: "BHD",
    totalPrice: 12.5,
    itemCount: 3,
    status: "new",
  });
});

test("extractInboxPayload records view-once, animated and voice-length flags", () => {
  const sticker = extractInboxPayload({
    type: "sticker",
    sticker: { id: "s-1", animated: true, view_once: true },
  });
  assert.deepEqual(sticker?.media, { viewOnce: true, animated: true, seconds: null });

  const voice = extractInboxPayload({ type: "voice", voice: { id: "v-1", seconds: 12 } });
  assert.deepEqual(voice?.media, { viewOnce: false, animated: false, seconds: 12 });

  // A plain image carries no flags, so there is no payload at all.
  assert.equal(extractInboxPayload({ type: "image", image: { id: "i-1" } }), null);
});

test("extractInboxPayload returns null for plain text", () => {
  assert.equal(extractInboxPayload({ type: "text", text: { body: "hello" } }), null);
});
test("normalizeEventResponses keeps the latest reply per participant", () => {
  assert.deepEqual(
    normalizeEventResponses([
      { participant: "97333123456@s.whatsapp.net", response: "GOING", timestamp: 1 },
      { participant: { phone: "97333123456", username: "" }, response: "NOT_GOING", timestamp: 2 },
      { participant: "sara", response: "GOING", timestamp: 3 },
    ]),
    [
      { participant: "97333123456", name: null, response: "NOT_GOING", timestamp: 2 },
      { participant: "sara", name: null, response: "GOING", timestamp: 3 },
    ]
  );
  assert.equal(normalizeEventResponses(undefined), null);
  assert.equal(normalizeEventResponses([]), null);
});

test("extractInboxEventResponse parses an event_response action", () => {
  // Nested shape (the live WHAPI webhook) with a device-local target.
  assert.deepEqual(
    extractInboxEventResponse({
      type: "action",
      chat_id: "97339116526@s.whatsapp.net",
      action: {
        type: "event_response",
        target: "PsqoukUxtrbn898-hRK58AwAkMU",
        event_response: {
          participant: "97339116526@s.whatsapp.net",
          timestamp: null,
        },
      },
    }),
    {
      targetId: "PsqoukUxtrbn898-hRK58AwAkMU",
      chatId: "97339116526@s.whatsapp.net",
      participant: "97339116526",
      name: null,
      response: "UNKNOWN",
      timestamp: null,
    }
  );

  // Flat shape (participant/response/timestamp directly on `action`).
  assert.deepEqual(
    extractInboxEventResponse({
      type: "action",
      action: {
        type: "event_response",
        participant: "97333123456",
        response: "GOING",
        timestamp: 1675964377,
      },
    }),
    {
      targetId: null,
      chatId: null,
      participant: "97333123456",
      name: null,
      response: "GOING",
      timestamp: 1675964377,
    }
  );

  assert.equal(
    extractInboxEventResponse({ type: "action", action: { type: "reaction", target: "msg-1", emoji: "👍" } }),
    null
  );
  assert.equal(
    extractInboxEventResponse({ type: "action", action: { type: "event_response", target: "m1" } }),
    null
  );
});

test("extractInboxEventEdit parses an edit action targeting an event", () => {
  assert.deepEqual(
    extractInboxEventEdit({
      type: "action",
      action: {
        type: "edit",
        target: "msg-9",
        edited_type: "event",
        edited_content: {
          event: {
            name: "New title",
            description: "Updated",
            start: 1796800000,
            is_canceled: false,
            responses: [{ participant: "97333123456@s.whatsapp.net", response: "GOING", timestamp: 5 }],
          },
        },
      },
    }),
    {
      targetId: "msg-9",
      title: "New title",
      description: "Updated",
      startTime: 1796800000,
      joinLink: null,
      isCanceled: false,
      responses: [{ participant: "97333123456", name: null, response: "GOING", timestamp: 5 }],
    }
  );
  assert.equal(
    extractInboxEventEdit({ type: "action", action: { type: "edit", target: "m", edited_type: "text" } }),
    null
  );
});

test("extractInboxPayload includes event responses", () => {
  const payload = extractInboxPayload({
    type: "event",
    event: {
      name: "Kickoff",
      start: 1796800000,
      responses: [{ participant: "97333123456@s.whatsapp.net", response: "GOING", timestamp: 1 }],
    },
  });
  assert.deepEqual(payload?.event?.responses, [
    { participant: "97333123456", name: null, response: "GOING", timestamp: 1 },
  ]);
});
test("extractInboxEventUpdate reads the full RSVP list from a messages.patch update", () => {
  assert.deepEqual(
    extractInboxEventUpdate({
      id: "PsqoukUxtrbn898-wJAWqd0L7g",
      trigger: { type: "action", action: { type: "event_response", target: "PsqoukUxtrbn898-hRK58AwAkMU" } },
      before_update: { type: "event", event: { name: "Test 3", responses: [] } },
      after_update: {
        type: "event",
        chat_id: "97339116526@s.whatsapp.net",
        event: {
          name: "Test 3",
          responses: [
            { participant: "97339116526@s.whatsapp.net", response: "GOING", timestamp: 1796817344 },
          ],
        },
      },
      changes: ["event"],
    }),
    {
      targetId: "PsqoukUxtrbn898-wJAWqd0L7g",
      chatId: "97339116526@s.whatsapp.net",
      responses: [
        { participant: "97339116526", name: null, response: "GOING", timestamp: 1796817344 },
      ],
    }
  );

  // Defensive `content.responses` shape.
  assert.deepEqual(
    extractInboxEventUpdate({
      id: "m1",
      after_update: {
        type: "event",
        content: {
          responses: [{ participant: "1234567890@s.whatsapp.net", response: "NOT_GOING", timestamp: 5 }],
        },
      },
    })?.responses,
    [{ participant: "1234567890", name: null, response: "NOT_GOING", timestamp: 5 }]
  );

  // Any value that is neither GOING nor NOT_GOING (e.g. MAYBE) is preserved as
  // UNKNOWN rather than dropped; the Event card renders that group as "Maybe".
  const maybe = extractInboxEventUpdate({
    id: "m2",
    after_update: {
      type: "event",
      chat_id: "1234567890@s.whatsapp.net",
      event: {
        name: "Maybe event",
        responses: [
          { participant: "1234567890@s.whatsapp.net", response: "MAYBE", timestamp: 7 },
          { participant: "0987654321@s.whatsapp.net", response: "SOMETHING_ELSE", timestamp: 8 },
        ],
      },
    },
  });
  assert.deepEqual(
    maybe?.responses.map((entry) => entry.response),
    ["UNKNOWN", "UNKNOWN"]
  );

  // Not an event update.
  assert.equal(extractInboxEventUpdate({ id: "x", after_update: { type: "poll" } }), null);
});

test("isGroupChatId / isGroupChatPhone detect WhatsApp group ids", () => {
  assert.equal(isGroupChatId("120363413644989223@g.us"), true);
  assert.equal(isGroupChatId("97339116526@s.whatsapp.net"), false);
  assert.equal(isGroupChatId(null), false);

  assert.equal(isGroupChatPhone("120363413644989223"), true);
  // Longer than E.164's 15-digit max -> group/non-phone key.
  assert.equal(isGroupChatPhone("1234567890123456"), true);
  assert.equal(isGroupChatPhone("97339116526"), false);
  assert.equal(isGroupChatPhone("+97339116526"), false);
});

test("inboxSendRecipient uses @g.us for groups and plain digits for 1:1 chats", () => {
  // Real reported example: group id stored as digits.
  assert.equal(
    inboxSendRecipient("120363040833382310", false),
    "120363040833382310@g.us"
  );
  assert.equal(
    inboxSendRecipient("120363040833382310", true),
    "120363040833382310@g.us"
  );
  assert.equal(
    inboxSendRecipient("120363040833382310@g.us", false),
    "120363040833382310@g.us"
  );
  // Stored is_group=true wins even if the digits don't match the pattern.
  assert.equal(inboxSendRecipient("12345", true), "12345@g.us");
  // Long numeric group keys (>15 digits) are detected as groups.
  assert.equal(inboxSendRecipient("1234567890123456", false), "1234567890123456@g.us");

  // 1:1 chats stay on plain digits.
  assert.equal(inboxSendRecipient("97333123456", false), "97333123456");
  assert.equal(inboxSendRecipient("+973 3312 3456", null), "97333123456");
  assert.equal(inboxSendRecipient("97333123456@s.whatsapp.net", false), "97333123456");
});

test("contactProfileLookupId prefers a stored LID, otherwise plain digits", () => {
  assert.equal(contactProfileLookupId("97339116526", "123456789012345@lid"), "123456789012345@lid");
  assert.equal(contactProfileLookupId("97339116526", null), "97339116526");
  assert.equal(contactProfileLookupId("+973 3911 6526", "not-a-lid"), "97339116526");
});

test("mergeProfileFields fresh values overwrite raw placeholders and preserve missing ones", () => {
  const existing = {
    contactName: "120363413644989223",
    profilePicUrl: "https://example.invalid/old.jpg",
    about: "Old about",
  };
  const refreshed = mergeProfileFields(existing, {
    name: "  ZZ QA Groups 1796800645267  ",
    profilePicUrl: "https://example.invalid/new.jpg",
    about: null,
  });
  assert.deepEqual(refreshed, {
    contactName: "ZZ QA Groups 1796800645267",
    profilePicUrl: "https://example.invalid/new.jpg",
    about: "Old about",
  });

  // Empty/missing fresh values never wipe what is already stored.
  const kept = mergeProfileFields(refreshed, {
    name: "   ",
    profilePicUrl: null,
    about: undefined,
  });
  assert.deepEqual(kept, refreshed);
});

test("isRawContactName detects names that are just the raw phone/group id", () => {
  assert.equal(isRawContactName("120363413644989223", "120363413644989223"), true);
  assert.equal(isRawContactName("+97339116526", "97339116526"), true);
  assert.equal(isRawContactName("ZZ QA Groups 1796800645267", "120363413644989223"), false);
  assert.equal(isRawContactName("", "97339116526"), false);
});
