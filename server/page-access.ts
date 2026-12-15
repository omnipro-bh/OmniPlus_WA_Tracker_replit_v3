/**
 * Effective page access = plan matrix ← legacy subscription overrides ←
 * per-user overrides.
 *
 * The user layer (`users.page_access_overrides`) exists because overrides used
 * to be stored only on the subscription: an admin with no active subscription
 * (e.g. the account owner) could not save the drawer at all, so unchecked pages
 * came back on the next login. User-level overrides always win — including an
 * explicit `false`, which is the whole point of the drawer.
 */
import { PAGE_ACCESS_KEYS } from "@shared/page-access";

export type PageAccessMap = Record<string, boolean>;

export { PAGE_ACCESS_KEYS };

export interface PlanPageAccessInput {
  /** `plans.page_access` */
  pageAccess?: unknown;
  /** Plan-level gates that predate the matrix. */
  inboxAccess?: boolean | null;
  newsletterAccess?: boolean | null;
  aiStudioAccess?: boolean | null;
}

export interface UserPageAccessInput {
  /** `users.page_access_overrides` */
  pageAccessOverrides?: unknown;
  /** Admin allow-lists that can only widen access. */
  safetyMeterAllowed?: boolean | null;
  labelManagementAllowed?: boolean | null;
}

export interface PageAccessInput {
  /** Null when the tenant has no active subscription. */
  plan?: PlanPageAccessInput | null;
  subscription?: { pageAccess?: unknown } | null;
  user?: UserPageAccessInput | null;
  /** `default_page_access` setting, used when there is no plan. */
  fallback?: unknown;
}

export interface PageAccessResult {
  effectivePageAccess: PageAccessMap;
  /** The explicit per-user layer only (no plan defaults). */
  overrides: PageAccessMap;
  hasOverrides: boolean;
}

/** Normalise a jsonb blob into a boolean map. Anything but `true` is `false`. */
export function toPageAccessMap(value: unknown): PageAccessMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const map: PageAccessMap = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    map[key] = raw === true;
  }
  return map;
}

/**
 * Keep only known page keys and coerce to booleans. Used when persisting the
 * admin drawer so junk keys can never reach the database.
 */
export function sanitizePageAccessOverrides(value: unknown): PageAccessMap {
  const map = toPageAccessMap(value);
  const clean: PageAccessMap = {};
  for (const key of PAGE_ACCESS_KEYS) {
    if (Object.prototype.hasOwnProperty.call(map, key)) clean[key] = map[key];
  }
  return clean;
}

export function computePageAccess(input: PageAccessInput): PageAccessResult {
  const user = input.user ?? {};
  const base = input.plan
    ? toPageAccessMap(input.plan.pageAccess)
    : toPageAccessMap(input.fallback);

  // Later layers win. Legacy subscription overrides sit below user overrides so
  // rows written before this change keep applying.
  const overrides: PageAccessMap = {
    ...toPageAccessMap(input.subscription?.pageAccess),
    ...toPageAccessMap(user.pageAccessOverrides),
  };

  const effective: PageAccessMap = {};
  // Start from "denied" so a missing key is never reported as `undefined`.
  for (const key of PAGE_ACCESS_KEYS) effective[key] = false;
  Object.assign(effective, base, overrides);
  const hasOwn = (key: string) => Object.prototype.hasOwnProperty.call(overrides, key);
  /** Plan-derived default — only when the user has no explicit answer. */
  const fill = (key: string, value: boolean) => {
    if (!hasOwn(key)) effective[key] = value;
  };

  // Plan gates that predate the matrix stay the source of truth for their page,
  // exactly as `/api/me` did before, unless the user was explicitly granted or
  // denied that page.
  fill("inbox", input.plan ? !!input.plan.inboxAccess : effective.inbox === true);
  fill(
    "newsletters",
    input.plan ? !!input.plan.newsletterAccess : effective.newsletters === true,
  );
  fill("aiStudio", input.plan ? !!input.plan.aiStudioAccess : effective.aiStudio === true);

  // Contacts and Meta Templates got their own matrix keys after they shipped
  // sharing the Inbox / Templates gates, so inherit those when unset.
  fill("contacts", effective.inbox === true || effective.contacts === true);
  fill("metaTemplates", effective.templates === true || effective.metaTemplates === true);

  // Team (sub-users) is open to any owner account unless a plan or an override
  // says otherwise — it was never plan-gated before, so default it on.
  fill(
    "team",
    Object.prototype.hasOwnProperty.call(base, "team") ? base.team === true : true,
  );

  // Per-user allowances can only widen access, never narrow it.
  if (user.safetyMeterAllowed) fill("safetyMeter", true);
  if (user.labelManagementAllowed) fill("labelLogs", true);

  return {
    effectivePageAccess: effective,
    overrides,
    hasOverrides: Object.keys(overrides).length > 0,
  };
}

/** Every page on — the truth for an admin who has no explicit overrides yet. */
export function allPagesAllowed(): PageAccessMap {
  return Object.fromEntries(PAGE_ACCESS_KEYS.map((key) => [key, true]));
}

/** True when the user carries any explicit Page Access override at all. */
export function hasPageAccessOverrides(user: unknown): boolean {
  const map = (user as { pageAccessOverrides?: unknown } | null | undefined)?.pageAccessOverrides;
  if (!map || typeof map !== "object" || Array.isArray(map)) return false;
  return Object.keys(map as Record<string, unknown>).length > 0;
}

/**
 * Decide one plan-gated page from the three inputs the API guard gathers.
 *
 * Same precedence as `computePageAccess` and the client sidebar: an explicit
 * per-user override wins, then a platform admin with no overrides of their own
 * bypasses the matrix, then the plan flag decides. No active subscription (or no
 * plan) means "not included".
 */
export function decideGatedPage(input: {
  override?: boolean;
  role?: string | null;
  hasOverrides?: boolean;
  planFlag?: boolean | null;
}): boolean {
  if (input.override !== undefined) return input.override;
  if (input.role === "admin" && input.hasOverrides !== true) return true;
  return input.planFlag === true;
}
