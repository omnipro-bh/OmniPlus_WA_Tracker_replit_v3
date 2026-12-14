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
