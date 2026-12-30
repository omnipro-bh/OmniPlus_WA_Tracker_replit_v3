import { test } from "node:test";
import assert from "node:assert";

// server/channel-access.ts imports the lazy DB pool; never queried in these tests.
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5432/test";

const {
  removeChannelIdFromAllowList,
  filterAssignableChannelIds,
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
