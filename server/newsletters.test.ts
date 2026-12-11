import assert from "node:assert/strict";
import test from "node:test";

import {
  isNewsletterChatId,
  isTrackingPremiumError,
  newsletterAddress,
  normalizeNewsletterPoll,
  normalizeNewsletterPollPatch,
  normalizeNewsletterPost,
  parseNewsletterPostRequest,
} from "./newsletter-helpers";

test("isNewsletterChatId only accepts the @newsletter suffix", () => {
  assert.equal(isNewsletterChatId("120363000000000000@newsletter"), true);
  assert.equal(isNewsletterChatId("120363000000000000@NEWSLETTER"), true);
  assert.equal(isNewsletterChatId("120363000000000000@g.us"), false);
  assert.equal(isNewsletterChatId("4915112345678"), false);
  assert.equal(isNewsletterChatId(null), false);
  assert.equal(isNewsletterChatId(undefined), false);
});

test("newsletterAddress canonicalizes channel ids and rejects other chats", () => {
  assert.equal(
    newsletterAddress("120363000000000000@newsletter"),
    "120363000000000000@newsletter"
  );
  // Suffix case is normalised away.
  assert.equal(
    newsletterAddress(" 120363000000000000@Newsletter "),
    "120363000000000000@newsletter"
  );
  // A 1:1 chat, a group and a broadcast list must never look like a channel.
  assert.equal(newsletterAddress("4915112345678@s.whatsapp.net"), null);
  assert.equal(newsletterAddress("120363000000000000@g.us"), null);
  assert.equal(newsletterAddress("status@broadcast"), null);
  // Garbage in front of the suffix is not a channel id, and digits must not be
  // salvaged out of it (`abc123@newsletter` used to become channel 123).
  assert.equal(newsletterAddress("@newsletter"), null);
  assert.equal(newsletterAddress("abc123@newsletter"), null);
  assert.equal(newsletterAddress("120363-000000000000@newsletter"), null);
  assert.equal(newsletterAddress("12@newsletter"), null);
  assert.equal(newsletterAddress("1203630000000000000x@newsletter"), null);
  assert.equal(newsletterAddress(42), null);
});

test("isTrackingPremiumError only flags plan limitations", () => {
  // The real trial-plan rejection.
  assert.equal(isTrackingPremiumError("trial version limit exceeded"), true);
  assert.equal(isTrackingPremiumError("Premium feature: upgrade your plan"), true);
  assert.equal(isTrackingPremiumError("subscription limit reached"), true);
  // Authorization / network failures stay retryable.
  assert.equal(isTrackingPremiumError("Channel not authorized"), false);
  assert.equal(isTrackingPremiumError("fetch failed"), false);
  assert.equal(isTrackingPremiumError("rate limit exceeded"), false);
  assert.equal(isTrackingPremiumError(""), false);
  assert.equal(isTrackingPremiumError(null), false);
});

test("normalizeNewsletterPoll keeps option names and vote counts", () => {
  const poll = normalizeNewsletterPoll({
    title: "Pick one",
    options: ["Alpha", "Beta"],
    results: [
      { name: "Alpha", count: 7 },
      { name: "Beta", count: 2 },
    ],
    total: 9,
  });

  assert.deepEqual(poll, {
    title: "Pick one",
    options: [
      { id: null, name: "Alpha", count: 7 },
      { id: null, name: "Beta", count: 2 },
    ],
    total: 9,
  });

  // Object-shaped options (gateway history) map by name too.
  const objectOptions = normalizeNewsletterPoll({
    title: "Pick",
    options: [{ name: "One" }, { name: "Two" }],
    results: [{ name: "Two", count: 4 }],
  });
  assert.deepEqual(objectOptions?.options, [
    { id: null, name: "One", count: 0 },
    { id: null, name: "Two", count: 4 },
  ]);
  // Total is recomputed when the payload omits it.
  assert.equal(objectOptions?.total, 4);

  assert.equal(normalizeNewsletterPoll({ options: [] }), null);
  assert.equal(normalizeNewsletterPoll(null), null);
});

test("normalizeNewsletterPost maps a text post", () => {
  const row = normalizeNewsletterPost({
    id: "msg-1",
    chat_id: "120363000000000000@newsletter",
    chat_name: "OmniPlus News",
    type: "text",
    text: { body: "Hello subscribers" },
    timestamp: 1735689600,
    from_me: true,
  });

  assert.ok(row);
  assert.equal(row!.providerMessageId, "msg-1");
  assert.equal(row!.content, "Hello subscribers");
  assert.equal(row!.messageType, "text");
  assert.equal(row!.mediaType, null);
  assert.equal(row!.mediaUrl, null);
  assert.equal(row!.pollResults, null);
  assert.equal(row!.isPaidPartnership, false);
  assert.equal(row!.fromMe, true);
  assert.equal(row!.createdAt.getTime(), 1735689600 * 1000);
});

test("normalizeNewsletterPost marks posts from other admins and paid partnerships", () => {
  const row = normalizeNewsletterPost({
    id: "msg-2",
    type: "text",
    text: { body: "Promo" },
    from_me: false,
    context: { paid_partnership: true },
  });

  assert.ok(row);
  assert.equal(row!.fromMe, false);
  assert.equal(row!.isPaidPartnership, true);
});

test("normalizeNewsletterPost maps media and poll posts", () => {
  const image = normalizeNewsletterPost({
    id: "img-1",
    type: "image",
    image: { link: "https://cdn.example.com/a.jpg", caption: "Look at this" },
  });
  assert.ok(image);
  assert.equal(image!.messageType, "image");
  assert.equal(image!.mediaType, "image");
  assert.equal(image!.mediaUrl, "https://cdn.example.com/a.jpg");
  assert.equal(image!.content, "Look at this");

  const poll = normalizeNewsletterPost({
    id: "poll-1",
    type: "poll",
    poll: { title: "Best day?", options: ["Friday", "Monday"] },
  });
  assert.ok(poll);
  assert.equal(poll!.messageType, "poll");
  assert.equal(poll!.content, "Best day?");
  assert.equal(poll!.pollResults?.options.length, 2);

  // Quiz payloads take the same path.
  const quiz = normalizeNewsletterPost({
    id: "quiz-1",
    type: "quiz",
    quiz: { title: "2+2?", options: ["4", "5"] },
  });
  assert.equal(quiz!.messageType, "poll");

  // No provider id means the dedupe index cannot work — drop the row.
  assert.equal(normalizeNewsletterPost({ type: "text", text: { body: "x" } }), null);
  assert.equal(normalizeNewsletterPost(null), null);
});

test("normalizeNewsletterPollPatch accepts poll snapshots only", () => {
  const patch = normalizeNewsletterPollPatch({
    id: "poll-1",
    changes: ["poll"],
    poll: {
      title: "Best day?",
      options: ["Friday", "Monday"],
      results: [
        { name: "Friday", count: 5 },
        { name: "Monday", count: 1 },
      ],
    },
  });

  assert.ok(patch);
  assert.equal(patch!.providerMessageId, "poll-1");
  assert.equal(patch!.pollResults.total, 6);
  assert.deepEqual(patch!.pollResults.options.map((option) => option.count), [5, 1]);

  // A target id under another key still resolves.
  const aliased = normalizeNewsletterPollPatch({
    message_id: "poll-2",
    quiz: { title: "Q", options: ["A", "B"] },
  });
  assert.equal(aliased?.providerMessageId, "poll-2");

  // Non-poll updates, updates without a target and updates without options are ignored.
  assert.equal(
    normalizeNewsletterPollPatch({ id: "m1", changes: ["status"], status: "read" }),
    null
  );
  assert.equal(normalizeNewsletterPollPatch({ changes: ["poll"], poll: { options: ["A"] } }), null);
  assert.equal(normalizeNewsletterPollPatch({ id: "m1", changes: ["poll"] }), null);
});

test("parseNewsletterPostRequest accepts text, media, link and poll posts", () => {
  const text = parseNewsletterPostRequest({ type: "text", text: "  Hi  " });
  assert.ok(text.ok);
  assert.deepEqual(text.ok && text.value, {
    type: "text",
    text: "Hi",
    media: null,
    poll: null,
    paidPartnership: false,
  });

  const link = parseNewsletterPostRequest({ type: "link", text: "https://example.com" });
  assert.ok(link.ok);
  assert.equal(link.ok && link.value.type, "link");

  const image = parseNewsletterPostRequest({
    type: "image",
    media: "https://cdn.example.com/a.jpg",
    text: "caption",
    paidPartnership: true,
  });
  assert.ok(image.ok);
  assert.equal(image.ok && image.value.media, "https://cdn.example.com/a.jpg");
  assert.equal(image.ok && image.value.paidPartnership, true);

  const poll = parseNewsletterPostRequest({
    type: "poll",
    poll: { title: "Lunch?", options: ["Pizza", "Sushi"], multi: true },
  });
  assert.ok(poll.ok);
  assert.deepEqual(poll.ok && poll.value.poll, {
    title: "Lunch?",
    options: ["Pizza", "Sushi"],
    multi: true,
  });

  // Quiz/question arrive as poll bodies from the composer.
  const quiz = parseNewsletterPostRequest({
    type: "poll",
    poll: { title: "2+2?", options: [{ text: "4" }, { text: "5" }] },
  });
  assert.ok(quiz.ok);
  assert.deepEqual(quiz.ok && quiz.value.poll?.options, ["4", "5"]);
});

test("parseNewsletterPostRequest rejects invalid payloads before anything is sent", () => {
  const unsupported = parseNewsletterPostRequest({ type: "document", text: "x" });
  assert.equal(unsupported.ok, false);

  const emptyText = parseNewsletterPostRequest({ type: "text", text: "   " });
  assert.equal(emptyText.ok, false);

  const missingMedia = parseNewsletterPostRequest({ type: "video" });
  assert.equal(missingMedia.ok, false);

  const pollWithoutQuestion = parseNewsletterPostRequest({
    type: "poll",
    poll: { options: ["A", "B"] },
  });
  assert.equal(pollWithoutQuestion.ok, false);

  const pollTooFewOptions = parseNewsletterPostRequest({
    type: "poll",
    poll: { title: "Q", options: ["Only"] },
  });
  assert.equal(pollTooFewOptions.ok, false);

  const pollTooManyOptions = parseNewsletterPostRequest({
    type: "poll",
    poll: { title: "Q", options: Array.from({ length: 13 }, (_, i) => `Option ${i}`) },
  });
  assert.equal(pollTooManyOptions.ok, false);

  const tooLong = parseNewsletterPostRequest({ type: "text", text: "x".repeat(4001) });
  assert.equal(tooLong.ok, false);
});
