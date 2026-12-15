import { storage } from "./storage";
import { decideGatedPage, hasPageAccessOverrides } from "./page-access";

/**
 * Read one page's explicit per-user override, if any.
 *
 * Overrides live on `users.page_access_overrides` (written by Admin → User
 * Details & Overrides) and win over the plan flag in both directions: `false`
 * closes a page the plan allows, `true` opens one it does not.
 */
export function pageAccessOverride(user: unknown, key: string): boolean | undefined {
  const map = (user as { pageAccessOverrides?: unknown } | null | undefined)?.pageAccessOverrides;
  if (!map || typeof map !== "object" || Array.isArray(map)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(map, key)) return undefined;
  return (map as Record<string, unknown>)[key] === true;
}

/** Resolve a plan-gated page, letting an explicit per-user override win. */
async function resolveGatedPage(
  ownerId: number,
  key: string,
  planValue: (plan: any) => boolean,
): Promise<boolean> {
  const user = await storage.getUser(ownerId);
  const role = (user as { role?: string } | null)?.role ?? null;
  const hasOverrides = hasPageAccessOverrides(user);

  // An explicit answer (or the admin bypass) settles it without touching the
  // subscription tables.
  const override = pageAccessOverride(user, key);
  if (override !== undefined) return decideGatedPage({ override, role, hasOverrides });
  if (role === "admin" && !hasOverrides) return decideGatedPage({ role, hasOverrides });

  const subscription = await storage.getActiveSubscriptionForUser(ownerId);
  if (!subscription) return decideGatedPage({ role, hasOverrides, planFlag: false });
  const plan = await storage.getPlan(subscription.planId);
  return decideGatedPage({
    role,
    hasOverrides,
    planFlag: plan ? planValue(plan) : false,
  });
}

/**
 * Resolve the tenant's Inbox plan flag.
 *
 * `ownerId` is the tenant (owner) id. Agents operate on their owner's plan, so
 * callers should pass `effectiveUserId(req)` (which already resolves to the
 * parent for agents). Returns false when there is no active subscription or no
 * plan — which is the same "not included" answer the UI gate produces.
 */
export async function resolveInboxAccess(ownerId: number): Promise<boolean> {
  return resolveGatedPage(ownerId, "inbox", (plan) => !!plan.inboxAccess);
}

/**
 * Resolve the tenant's WhatsApp Channels (newsletters) plan flag.
 *
 * Same rules as the inbox gate: agents use their owner's plan, and no active
 * subscription means no access. Every `/api/newsletters/*` route calls this
 * before touching the gateway.
 */
export async function resolveNewsletterAccess(ownerId: number): Promise<boolean> {
  return resolveGatedPage(ownerId, "newsletters", (plan) => !!plan.newsletterAccess);
}

/**
 * Resolve the tenant's AI Studio plan flag. Same rules as the inbox gate: agents
 * use their owner's plan, and no active subscription means no access.
 */
export async function resolveAiStudioAccess(ownerId: number): Promise<boolean> {
  return resolveGatedPage(ownerId, "aiStudio", (plan) => !!plan.aiStudioAccess);
}
