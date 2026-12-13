// Database integration from blueprint
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from "@shared/schema";

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

const rawConnectionString = process.env.DATABASE_URL;

// Local/loopback Postgres runs without TLS; managed providers (e.g. the Supabase
// pooler) require TLS and present a self-signed cert, so verification must be
// relaxed to match the previous `sslmode=require` behaviour.
const isLoopback = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(rawConnectionString);

// pg's ConnectionParameters merges the parsed connection string OVER explicitly
// passed options (`Object.assign({}, config, parse(connectionString))`). An
// `sslmode=require` in the URL parses to `ssl: {}` (empty object => rejectUnauthorized
// defaults to true) and would clobber the explicit `ssl` option below, producing
// SELF_SIGNED_CERT_IN_CHAIN against the Supabase self-signed cert. Strip `sslmode`
// from the URL so the explicit `ssl` config wins.
const connectionString = rawConnectionString
  .replace(/([?&])sslmode=[^&]*&?/, '$1')
  .replace(/[?&]$/, '');

export const POOL_MAX = Number(process.env.PG_POOL_MAX) || 50;

export const pool = new Pool({
  connectionString,
  ssl: isLoopback ? undefined : { rejectUnauthorized: false },
  // Inbox launch sizing. One Node process serves every agent; each Inbox poll
  // fans out to 3–5 short queries, so 10+ agents polling together can burst
  // past pg's default `max: 10` and queue. 50 leaves headroom while staying
  // below the server's max_connections. Override with PG_POOL_MAX.
  max: POOL_MAX,
  // Recycle idle clients (well under Postgres' own idle timeout) so a dropped
  // or restarted database never leaves us holding dead sockets.
  idleTimeoutMillis: 30_000,
  // Fail a request instead of hanging forever when the pool is saturated.
  connectionTimeoutMillis: 10_000,
  application_name: "omniplus-wa-tracker",
});

// An idle client that loses its connection emits 'error' on the pool. Without a
// listener Node treats it as an unhandled 'error' event and kills the process,
// so a database restart would take the whole app down.
pool.on("error", (error) => {
  console.error("[DB] Idle client error:", error.message);
});

/**
 * Log a warning once each time the pool crosses 80% capacity, re-arming only
 * after it drops back below 60% so a long plateau doesn't spam the log.
 */
let poolHighWaterWarned = false;
function checkPoolCapacity() {
  const used = pool.totalCount;
  const max = pool.options.max ?? POOL_MAX;
  if (max <= 0) return;
  const ratio = used / max;
  if (ratio >= 0.8) {
    if (!poolHighWaterWarned) {
      console.warn(
        `[DB] Connection pool at ${Math.round(ratio * 100)}% capacity (${used}/${max}).`
      );
      poolHighWaterWarned = true;
    }
  } else if (ratio < 0.6) {
    poolHighWaterWarned = false;
  }
}
pool.on("connect", checkPoolCapacity);
pool.on("acquire", checkPoolCapacity);
setInterval(checkPoolCapacity, 15_000).unref?.();

/** True when the pool is fully exhausted and requests are queued (load shed). */
export function isPoolSaturated(): boolean {
  const max = pool.options.max ?? POOL_MAX;
  return pool.totalCount >= max && pool.waitingCount > 0;
}

/** Live pool statistics for the health endpoint. */
export function poolStats() {
  return {
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
    max: pool.options.max ?? POOL_MAX,
  };
}

export const db = drizzle({ client: pool, schema });
