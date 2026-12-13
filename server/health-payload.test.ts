import assert from "node:assert/strict";
import test from "node:test";

import { buildHealthSnapshot } from "../server/health-payload";

test("buildHealthSnapshot exposes the documented health fields", () => {
  const snapshot = buildHealthSnapshot(
    { total: 42, idle: 5, waiting: 3, max: 50 },
    { rss: 256 * 1024 * 1024, heapUsed: 64 * 1024 * 1024 },
    987,
    true
  );

  assert.deepEqual(snapshot, {
    status: "ok",
    dbConnections: 42,
    dbMaxConnections: 50,
    dbIdleConnections: 5,
    dbWaitingRequests: 3,
    dbSaturated: true,
    memoryUsage: 256,
    heapUsed: 64,
    uptime: 987,
  });
});

test("buildHealthSnapshot rounds memory to one decimal place", () => {
  const snapshot = buildHealthSnapshot(
    { total: 0, idle: 0, waiting: 0, max: 50 },
    { rss: Math.round(1.26 * 1024 * 1024), heapUsed: 0 },
    0,
    false
  );

  assert.equal(snapshot.memoryUsage, 1.3);
  assert.equal(snapshot.uptime, 0);
  assert.equal(snapshot.dbSaturated, false);
});
