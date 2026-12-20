import test from "node:test";
import assert from "node:assert/strict";
import { isChannelRecipient, selectPushRecipients } from "./push-recipients";

test("channel-restricted agent is excluded from other channels", () => {
  assert.equal(isChannelRecipient([28], 3), false);
  assert.equal(isChannelRecipient([28], 28), true);
  assert.equal(isChannelRecipient([3, 28], 3), true);
  assert.equal(isChannelRecipient(["28"], 28), true);
});

test("null or empty channelIds means all channels", () => {
  assert.equal(isChannelRecipient(null, 3), true);
  assert.equal(isChannelRecipient(undefined, 3), true);
  assert.equal(isChannelRecipient([], 3), true);
  assert.equal(isChannelRecipient("unexpected", 3), true);
});

test("missing channelId keeps the legacy fan-out", () => {
  assert.equal(isChannelRecipient([28], null), true);
  assert.equal(isChannelRecipient([28], undefined), true);
});

test("selectPushRecipients includes owner and eligible active agents only", () => {
  const candidates = [
    { id: 8, status: "active", channelIds: null }, // owner
    { id: 114, status: "expired", channelIds: [28] }, // agent1: Demo2 only
    { id: 124, status: "active", channelIds: null }, // all channels
    { id: 125, status: "active", channelIds: [] }, // empty = all channels
    { id: 126, status: "suspended", channelIds: null }, // suspended agent
    { id: 127, status: "active", channelIds: [3] }, // explicit Demo
  ];

  assert.deepEqual(selectPushRecipients(candidates, 8, 3), [8, 124, 125, 127]);
  assert.deepEqual(selectPushRecipients(candidates, 8, 28), [8, 114, 124, 125]);
});

test("owner is always included for their own channels", () => {
  const candidates = [{ id: 8, status: "suspended", channelIds: [28] }];
  assert.deepEqual(selectPushRecipients(candidates, 8, 3), [8]);
});
