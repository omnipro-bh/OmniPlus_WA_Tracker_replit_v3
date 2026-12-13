import type { Express, Request, Response } from "express";
import { isPoolSaturated, poolStats } from "./db";
import { buildHealthSnapshot } from "./health-payload";
import { createLoadShedder } from "./load-shed";

/**
 * Operational endpoints for peak-load monitoring.
 *
 * The app runs as a single Node process per host, so the interesting numbers are
 * the database pool (the real concurrency ceiling) and RSS. The endpoint is
 * intentionally unauthenticated so an external uptime monitor or load balancer
 * can poll it without credentials; it exposes no tenant data.
 */

export function registerHealthRoutes(app: Express) {
  app.get("/api/health", (_req: Request, res: Response) => {
    // Monitoring must never be cached: a stale "ok" is worse than none.
    res.set("Cache-Control", "no-store");

    res.json(
      buildHealthSnapshot(
        poolStats(),
        process.memoryUsage(),
        process.uptime(),
        isPoolSaturated()
      )
    );
  });
}

/**
 * Shed optional traffic (activity feed, badge polling) once the pool is fully
 * in use and requests are already queued, keeping connections for critical
 * endpoints.
 */
export const shedWhenSaturated = createLoadShedder(isPoolSaturated);
