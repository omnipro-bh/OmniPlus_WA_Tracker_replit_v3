import { test } from "node:test";
import assert from "node:assert";

// branches.ts → storage.ts → db.ts needs DATABASE_URL at import. The pool is
// lazy and these tests only exercise pure validation helpers.
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5432/test";

const { branchChannelValidationError } = await import("./branches");
const { filterStaleBranchIds } = await import("./channel-access");

test("branchChannelValidationError accepts an owned ACTIVE + AUTHORIZED channel", () => {
  const row = {
    id: 75,
    userId: 8,
    label: "Demo 2",
    status: "ACTIVE",
    authStatus: "AUTHORIZED",
  };
  assert.equal(branchChannelValidationError(8, 75, row), null);
});

test("branchChannelValidationError rejects missing and other-tenant channels clearly", () => {
  const missing = branchChannelValidationError(8, 28, undefined);
  assert.equal(
    missing,
    "Channel #28 is no longer available — please choose another channel or All channels"
  );

  const foreign = branchChannelValidationError(8, 28, {
    id: 28,
    userId: 99,
    label: "Other tenant secret",
    status: "ACTIVE",
    authStatus: "AUTHORIZED",
  });
  assert.equal(
    foreign,
    "Channel #28 is no longer available — please choose another channel or All channels"
  );
  assert.equal(foreign?.includes("Other tenant secret"), false);
});

test("branchChannelValidationError rejects paused, inactive and unauthorized channels", () => {
  const paused = branchChannelValidationError(8, 27, {
    id: 27,
    userId: 8,
    label: "Coomni",
    status: "PAUSED",
    authStatus: "AUTHORIZED",
  });
  assert.equal(
    paused,
    'Channel "Coomni" is paused and unavailable — please choose another channel or All channels'
  );

  const pending = branchChannelValidationError(8, 74, {
    id: 74,
    userId: 8,
    label: "Demo",
    status: "ACTIVE",
    authStatus: "PENDING",
  });
  assert.equal(
    pending,
    'Channel "Demo" is not authorized and unavailable — please choose another channel or All channels'
  );

  const inactive = branchChannelValidationError(8, 73, {
    id: 73,
    userId: 8,
    label: "Old",
    status: "PENDING",
    authStatus: "AUTHORIZED",
  });
  assert.equal(
    inactive,
    'Channel "Old" is pending and unavailable — please choose another channel or All channels'
  );
});

test("filterStaleBranchIds selects only branches pointing at non-assignable channels", () => {
  const rows = [
    { id: 1, channelId: 28 },
    { id: 2, channelId: 75 },
    { id: 3, channelId: null },
    { id: 4, channelId: 27 },
    { id: 5, channelId: 28 },
  ];
  assert.deepEqual(filterStaleBranchIds(rows, new Set([75])), [1, 4, 5]);
  assert.deepEqual(filterStaleBranchIds(rows, new Set([28, 75, 27])), []);
  assert.deepEqual(filterStaleBranchIds([{ id: 9, channelId: null }], new Set()), []);
});
