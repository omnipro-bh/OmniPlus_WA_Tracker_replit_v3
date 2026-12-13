/**
 * Assemble the `/api/health` payload. Pure so the field contract (the part
 * uptime monitors depend on) can be tested without a database or a live server.
 */

export type PoolSnapshot = {
  total: number;
  idle: number;
  waiting: number;
  max: number;
};

export type MemorySnapshot = {
  rss: number;
  heapUsed: number;
};

function megabytes(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

export function buildHealthSnapshot(
  pool: PoolSnapshot,
  memory: MemorySnapshot,
  uptimeSeconds: number,
  saturated: boolean
) {
  return {
    status: "ok" as const,
    dbConnections: pool.total,
    dbMaxConnections: pool.max,
    // Extras for diagnosing queueing under load.
    dbIdleConnections: pool.idle,
    dbWaitingRequests: pool.waiting,
    dbSaturated: saturated,
    memoryUsage: megabytes(memory.rss),
    heapUsed: megabytes(memory.heapUsed),
    uptime: Math.round(uptimeSeconds),
  };
}
