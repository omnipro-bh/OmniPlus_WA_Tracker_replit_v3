import { storage } from "./storage";

/**
 * Resolve the tenant's Inbox plan flag.
 *
 * `ownerId` is the tenant (owner) id. Agents operate on their owner's plan, so
 * callers should pass `effectiveUserId(req)` (which already resolves to the
 * parent for agents). Returns false when there is no active subscription or no
 * plan — which is the same "not included" answer the UI gate produces.
 */
export async function resolveInboxAccess(ownerId: number): Promise<boolean> {
  const subscription = await storage.getActiveSubscriptionForUser(ownerId);
  if (!subscription) return false;
  const plan = await storage.getPlan(subscription.planId);
  return !!plan?.inboxAccess;
}
