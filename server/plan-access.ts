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

/**
 * Resolve the tenant's WhatsApp Channels (newsletters) plan flag.
 *
 * Same rules as the inbox gate: agents use their owner's plan, and no active
 * subscription means no access. Every `/api/newsletters/*` route calls this
 * before touching the gateway.
 */
export async function resolveNewsletterAccess(ownerId: number): Promise<boolean> {
  const subscription = await storage.getActiveSubscriptionForUser(ownerId);
  if (!subscription) return false;
  const plan = await storage.getPlan(subscription.planId);
  return !!plan?.newsletterAccess;
}

/**
 * Resolve the tenant's AI Studio plan flag. Same rules as the inbox gate: agents
 * use their owner's plan, and no active subscription means no access.
 */
export async function resolveAiStudioAccess(ownerId: number): Promise<boolean> {
  const subscription = await storage.getActiveSubscriptionForUser(ownerId);
  if (!subscription) return false;
  const plan = await storage.getPlan(subscription.planId);
  return !!plan?.aiStudioAccess;
}
