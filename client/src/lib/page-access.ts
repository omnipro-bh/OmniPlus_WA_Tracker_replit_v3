import type { User } from "@shared/schema";

type PageAccessUser = (User & {
  effectivePageAccess?: Record<string, boolean>;
  hasPageAccessOverrides?: boolean;
  impersonation?: { isImpersonating?: boolean };
  isAgent?: boolean;
}) | null | undefined;

/**
 * Admins see every page by default — but once an admin has explicit Page Access
 * overrides (Admin → User Details & Overrides), the matrix wins. That is the
 * whole point of the drawer: unchecking a page must hide it after re-login.
 */
export function bypassesPageAccess(user: PageAccessUser): boolean {
  if (!user || user.role !== "admin") return false;
  if (user.impersonation?.isImpersonating) return false;
  return user.hasPageAccessOverrides !== true;
}

/**
 * The Admin console itself is never hidden from an admin, so a mistaken
 * override can always be undone from the UI.
 */
export function isAdminConsoleAlwaysVisible(user: PageAccessUser): boolean {
  return !!user && user.role === "admin" && !user.impersonation?.isImpersonating;
}

/**
 * Whether the user may use AI Studio (and therefore the Workflow Builder's
 * AI Agent node).
 *
 * Same precedence as the sidebar and the route guard: an admin bypasses the
 * matrix until they have overrides of their own, otherwise the server-resolved
 * `effectivePageAccess.aiStudio` wins. The legacy top-level `aiStudioAccess`
 * flag is only a fallback for payloads served by an older build.
 */
export function hasAiStudioPageAccess(user: PageAccessUser): boolean {
  if (!user) return false;
  if (bypassesPageAccess(user)) return true;
  const effective = user.effectivePageAccess?.aiStudio;
  if (typeof effective === "boolean") return effective;
  return (user as { aiStudioAccess?: boolean }).aiStudioAccess === true;
}
