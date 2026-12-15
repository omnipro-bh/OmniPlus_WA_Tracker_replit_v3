/**
 * Account-status rules: suspending an owner must suspend its agents.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { accountBlockReason, isBlockingStatus } from "./account-status";

test("isBlockingStatus accepts only banned and suspended", () => {
  assert.equal(isBlockingStatus("banned"), true);
  assert.equal(isBlockingStatus("suspended"), true);
  assert.equal(isBlockingStatus("active"), false);
  assert.equal(isBlockingStatus("expired"), false);
  assert.equal(isBlockingStatus("pending"), false);
  assert.equal(isBlockingStatus(null), false);
  assert.equal(isBlockingStatus(undefined), false);
});

test("a healthy top-level account is allowed", () => {
  assert.equal(
    accountBlockReason({ status: "active", parentUserId: null }, null),
    null
  );
});

test("an active account with no parent ignores the owner argument", () => {
  assert.equal(
    accountBlockReason({ status: "active", parentUserId: null }, { status: "suspended" }),
    null
  );
});

test("the user's own suspension blocks them", () => {
  assert.equal(
    accountBlockReason({ status: "suspended", parentUserId: null }, null),
    "self"
  );
});

test("the user's own ban blocks them (even as an agent)", () => {
  assert.equal(
    accountBlockReason({ status: "banned", parentUserId: 7 }, { status: "active" }),
    "self"
  );
});

test("a suspended owner blocks its active agent", () => {
  assert.equal(
    accountBlockReason({ status: "active", parentUserId: 7 }, { status: "suspended" }),
    "owner"
  );
});

test("a banned owner blocks its active agent", () => {
  assert.equal(
    accountBlockReason({ status: "active", parentUserId: 7 }, { status: "banned" }),
    "owner"
  );
});

test("an active owner leaves its active agent alone", () => {
  assert.equal(
    accountBlockReason({ status: "active", parentUserId: 7 }, { status: "active" }),
    null
  );
});

test("an orphaned agent (missing owner row) fails closed", () => {
  assert.equal(
    accountBlockReason({ status: "active", parentUserId: 7 }, null),
    "owner"
  );
});
