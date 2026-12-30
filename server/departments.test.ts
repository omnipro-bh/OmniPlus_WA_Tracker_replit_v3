import { test } from "node:test";
import assert from "node:assert";

// departments.ts → storage.ts → db.ts needs DATABASE_URL at import. The pool is
// lazy and these tests only exercise pure validation/cleanup helpers.
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5432/test";

const { departmentChannelValidationError } = await import("./departments");
const { filterStaleDepartmentIds, isAssignableChannel } = await import("./channel-access");

test("departmentChannelValidationError accepts an owned ACTIVE + AUTHORIZED channel", () => {
  const row = {
    id: 75,
    userId: 8,
    label: "Demo 2",
    status: "ACTIVE",
    authStatus: "AUTHORIZED",
  };
  assert.equal(departmentChannelValidationError(8, 75, row), null);
});

test("departmentChannelValidationError rejects missing and other-tenant channels clearly", () => {
  const missing = departmentChannelValidationError(8, 28, undefined);
  assert.equal(
    missing,
    "Channel #28 is no longer available — please choose another channel or All channels"
  );

  const foreign = departmentChannelValidationError(8, 28, {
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

test("departmentChannelValidationError rejects paused, pending and unauthorized channels", () => {
  const paused = departmentChannelValidationError(8, 27, {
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

  const pending = departmentChannelValidationError(8, 74, {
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
});

test("isAssignableChannel requires ACTIVE + AUTHORIZED", () => {
  assert.equal(
    isAssignableChannel({ status: "ACTIVE", authStatus: "AUTHORIZED" }),
    true
  );
  assert.equal(isAssignableChannel({ status: "PAUSED", authStatus: "AUTHORIZED" }), false);
  assert.equal(isAssignableChannel({ status: "ACTIVE", authStatus: "PENDING" }), false);
  assert.equal(isAssignableChannel(null), false);
});

test("filterStaleDepartmentIds selects only departments pointing at non-assignable channels", () => {
  const rows = [
    { id: 4, channelId: 28 },
    { id: 5, channelId: 75 },
    { id: 6, channelId: null },
    { id: 7, channelId: 27 },
  ];
  assert.deepEqual(filterStaleDepartmentIds(rows, new Set([75])), [4, 7]);
  assert.deepEqual(filterStaleDepartmentIds(rows, new Set([28, 75, 27])), []);
  assert.deepEqual(filterStaleDepartmentIds([{ id: 1, channelId: null }], new Set()), []);
});
