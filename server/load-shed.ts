import type { NextFunction, Request, Response } from "express";

/**
 * Load shedding for optional traffic.
 *
 * Kept dependency-free (no database import) so the behaviour is unit-testable
 * and so the middleware can be wired to whatever saturation probe the caller
 * has. When the probe says the database pool is exhausted, refuse the request
 * before it can acquire a connection — that is the whole point: optional polls
 * must not queue ahead of send-message / get-chat.
 */

export type SaturationProbe = () => boolean;

export const LOAD_SHED_RETRY_AFTER_SECONDS = 5;

export function createLoadShedder(isSaturated: SaturationProbe) {
  return function loadShedder(_req: Request, res: Response, next: NextFunction) {
    if (!isSaturated()) {
      next();
      return;
    }

    // `Retry-After` lets a well-behaved poller back off instead of hammering.
    res.set("Retry-After", String(LOAD_SHED_RETRY_AFTER_SECONDS));
    res.status(503).json({
      error: "Service is busy. Please retry in a few seconds.",
      code: "DB_POOL_SATURATED",
    });
  };
}
