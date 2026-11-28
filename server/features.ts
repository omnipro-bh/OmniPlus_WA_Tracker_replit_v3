import type { NextFunction, Response } from "express";
import type { AuthRequest } from "./auth";
import { storage } from "./storage";

/**
 * Feature flags. Plan-level defaults live in `plans.features` (jsonb string[]);
 * per-user overrides live in `users.features` (jsonb { [featureId]: boolean }).
 * Resolution order: user override → plan list → disabled.
 */
export const FEATURE_IDS = ["zernio_coexistence"] as const;
export type FeatureId = (typeof FEATURE_IDS)[number];

export function featureEnabled(
  user: { features?: unknown } | null | undefined,
  plan: { features?: unknown } | null | undefined,
  featureId: FeatureId
): boolean {
  const override = user?.features as Record<string, boolean> | null | undefined;
  if (override && typeof override[featureId] === "boolean") {
    return override[featureId];
  }
  const planFeatures = Array.isArray((plan as any)?.features)
    ? ((plan as any).features as unknown[])
    : [];
  return planFeatures.includes(featureId);
}

/** Route middleware: 403 unless the effective user's plan has the feature. */
export function requireFeature(featureId: FeatureId) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    const effectiveUserId = req.impersonatedUser?.id || req.userId!;
    const subscription = await storage.getActiveSubscriptionForUser(effectiveUserId);
    const plan = subscription ? await storage.getPlan(subscription.planId) : undefined;
    const user = await storage.getUser(effectiveUserId);
    if (!featureEnabled(user, plan, featureId)) {
      return res.status(403).json({ error: `This feature is not available on your plan.` });
    }
    next();
  };
}
