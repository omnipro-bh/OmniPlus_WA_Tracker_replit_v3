import { test } from "node:test";
import assert from "node:assert";

// server/channel-access.ts imports the lazy DB pool; never queried in these tests.
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5432/test";

const {
  removeChannelIdFromAllowList,
  filterAssignableChannelIds,
  inboundChannelInactiveReason,
  isInboundChannelActive,
} = await import("./channel-access");

test("removeChannelIdFromAllowList drops the deleted channel and keeps the rest", () => {
  assert.deepEqual(removeChannelIdFromAllowList([28, 75], 28), [75]);
  assert.deepEqual(removeChannelIdFromAllowList(["28", "75", 80], 28), [75, 80]);
  assert.deepEqual(removeChannelIdFromAllowList([28], 28), []);
  assert.deepEqual(removeChannelIdFromAllowList([28, "28"], 28), []);
});

test("removeChannelIdFromAllowList leaves lists without the channel (and all-access values) untouched", () => {
  assert.equal(removeChannelIdFromAllowList([75, 80], 28), undefined);
  assert.equal(removeChannelIdFromAllowList([], 28), undefined);
  assert.equal(removeChannelIdFromAllowList(null, 28), undefined);
  assert.equal(removeChannelIdFromAllowList(undefined, 28), undefined);
  assert.equal(removeChannelIdFromAllowList("bad", 28), undefined);
});

test("removeChannelIdFromAllowList cleans malformed and duplicate entries", () => {
  assert.deepEqual(removeChannelIdFromAllowList([0, -1, "x", 28, 75, "75"], 28), [75]);
});

test("filterAssignableChannelIds keeps only currently assignable channels", () => {
  assert.deepEqual(filterAssignableChannelIds([28, 75, 80], new Set([75, 80])), [75, 80]);
  assert.deepEqual(filterAssignableChannelIds([28], new Set([75])), []);
  assert.equal(filterAssignableChannelIds([75, 80], new Set([75, 80])), undefined);
  assert.equal(filterAssignableChannelIds(null, new Set([75])), undefined);
  assert.equal(filterAssignableChannelIds([], new Set([75])), undefined);
});

test("inboundChannelInactiveReason accepts only an active, authorized, unexpired channel", () => {
  const now = new Date("2027-01-02T12:00:00Z");
  const active = {
    status: "ACTIVE",
    authStatus: "AUTHORIZED",
    expiresAt: new Date("2027-01-03T12:00:00Z"),
    stopped: false,
    whapiStatus: "active",
  };
  assert.equal(inboundChannelInactiveReason(active, now), null);
  assert.equal(isInboundChannelActive(active, now), true);
  // String timestamps (e.g. serialized rows) are accepted, and no expiry is fine.
  assert.equal(isInboundChannelActive({ ...active, expiresAt: "2027-01-03T12:00:00Z" }, now), true);
  assert.equal(isInboundChannelActive({ ...active, expiresAt: null }, now), true);
});

test("inboundChannelInactiveReason rejects paused, pending, unauthorized and stopped channels", () => {
  const now = new Date("2027-01-02T12:00:00Z");
  const future = new Date("2027-01-03T12:00:00Z");
  const base = {
    status: "ACTIVE",
    authStatus: "AUTHORIZED",
    expiresAt: future,
    stopped: false,
    whapiStatus: "active",
  };
  assert.equal(inboundChannelInactiveReason(null, now), "missing");
  assert.equal(inboundChannelInactiveReason({ ...base, status: "PAUSED" }, now), "not_active");
  assert.equal(inboundChannelInactiveReason({ ...base, status: "PENDING" }, now), "not_active");
  assert.equal(
    inboundChannelInactiveReason({ ...base, authStatus: "PENDING" }, now),
    "not_authorized"
  );
  assert.equal(inboundChannelInactiveReason({ ...base, stopped: true }, now), "stopped");
  assert.equal(
    inboundChannelInactiveReason({ ...base, whapiStatus: "stopped" }, now),
    "stopped"
  );
});

test("inboundChannelInactiveReason rejects expired channels", () => {
  const now = new Date("2027-01-02T12:00:00Z");
  const base = {
    status: "ACTIVE",
    authStatus: "AUTHORIZED",
    stopped: false,
    whapiStatus: "active",
  };
  assert.equal(
    inboundChannelInactiveReason({ ...base, expiresAt: new Date("2027-01-02T11:59:59Z") }, now),
    "expired"
  );
  assert.equal(
    inboundChannelInactiveReason({ ...base, expiresAt: "2027-01-02T12:00:00Z" }, now),
    "expired"
  );
  assert.equal(isInboundChannelActive({ ...base, expiresAt: "not-a-date" }, now), false);
});
