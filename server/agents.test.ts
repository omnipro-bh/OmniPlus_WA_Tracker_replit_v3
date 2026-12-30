import { test } from "node:test";
import assert from "node:assert";

// server/agents.ts → server/storage.ts → server/db.ts throws at import unless
// DATABASE_URL is set. Set a dummy (the pool is lazy and these tests never query).
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5432/test";

const { parseChannelIdList, channelAccessValidationError } = await import("./agents");

test("parseChannelIdList accepts numbers and numeric strings, dedupes and preserves order", () => {
  assert.deepEqual(parseChannelIdList([75]), [75]);
  assert.deepEqual(parseChannelIdList(["75"]), [75]);
  assert.deepEqual(parseChannelIdList([28, "75", 75, " 28 "]), [28, 75]);
  assert.deepEqual(parseChannelIdList([]), []);
});

test("parseChannelIdList rejects malformed IDs instead of dropping them", () => {
  for (const raw of [["abc"], [0], [-1], [1.5], [true], [null], [{}]]) {
    assert.throws(() => parseChannelIdList(raw), /Invalid channel id/);
  }
});

test("channelAccessValidationError accepts an owned ACTIVE + AUTHORIZED channel", () => {
  const rows = [
    { id: 75, userId: 8, label: "Demo 2", status: "ACTIVE", authStatus: "AUTHORIZED" },
  ];
  assert.equal(channelAccessValidationError(8, [75], rows), null);
});

test("channelAccessValidationError names paused and unauthorized channels", () => {
  const paused = channelAccessValidationError(
    8,
    [75],
    [{ id: 75, userId: 8, label: "Demo 2", status: "PAUSED", authStatus: "AUTHORIZED" }]
  );
  assert.equal(paused, 'Channel "Demo 2" is paused and cannot be assigned.');

  const pending = channelAccessValidationError(
    8,
    [74],
    [{ id: 74, userId: 8, label: "Demo", status: "PENDING", authStatus: "PENDING" }]
  );
  assert.equal(pending, 'Channel "Demo" is pending and cannot be assigned.');

  const unauthorized = channelAccessValidationError(
    8,
    [74],
    [{ id: 74, userId: 8, label: "Demo", status: "ACTIVE", authStatus: "PENDING" }]
  );
  assert.equal(unauthorized, 'Channel "Demo" is not authorized and cannot be assigned.');
});

test("channelAccessValidationError reports missing and other-tenant channels without leaking labels", () => {
  const stale = channelAccessValidationError(8, [28, 75], [
    { id: 75, userId: 8, label: "Demo 2", status: "ACTIVE", authStatus: "AUTHORIZED" },
  ]);
  assert.equal(stale, "Channel #28 is no longer available and cannot be assigned.");

  const foreign = channelAccessValidationError(8, [75], [
    { id: 75, userId: 99, label: "Other tenant secret", status: "ACTIVE", authStatus: "AUTHORIZED" },
  ]);
  assert.equal(foreign, "Channel #75 is no longer available and cannot be assigned.");
  assert.equal(foreign?.includes("Other tenant secret"), false);
});

test("channelAccessValidationError combines multiple specific failures", () => {
  const message = channelAccessValidationError(8, [28, 74, 75], [
    { id: 74, userId: 8, label: "Demo", status: "ACTIVE", authStatus: "PENDING" },
    { id: 75, userId: 8, label: "Demo 2", status: "PAUSED", authStatus: "AUTHORIZED" },
  ]);
  assert.equal(
    message,
    'Channel #28 is no longer available and cannot be assigned. ' +
      'Channel "Demo" is not authorized and cannot be assigned. ' +
      'Channel "Demo 2" is paused and cannot be assigned.'
  );
});
