/**
 * Per-user badge colors for the Inbox initials avatar.
 *
 * A user's `color` (hex, e.g. "#E0F2FE") is the soft background of their badge.
 * When it is unset, a stable pastel is derived from the user id so the same user
 * always gets the same colour. Each entry pairs the pale background with a dark
 * text colour for the initials.
 */
export type UserColor = { bg: string; text: string };

export const USER_COLORS: UserColor[] = [
  { bg: "#E0F2FE", text: "#0369A1" }, // sky
  { bg: "#FFE4E6", text: "#BE123C" }, // rose
  { bg: "#FEF3C7", text: "#92400E" }, // amber
  { bg: "#D1FAE5", text: "#047857" }, // emerald
  { bg: "#EDE9FE", text: "#6D28D9" }, // violet
  { bg: "#E0E7FF", text: "#4338CA" }, // indigo
  { bg: "#CFFAFE", text: "#0E7490" }, // cyan
  { bg: "#FFEDD5", text: "#C2410C" }, // orange
  { bg: "#FCE7F3", text: "#BE185D" }, // pink
  { bg: "#E2E8F0", text: "#475569" }, // slate
];

/** Resolve a user's badge colour from their stored `color` (or a stable id hash). */
export function userColorFor(user: { id: number; color?: string | null } | null | undefined): UserColor {
  const stored = (user?.color ?? "").trim().toLowerCase();
  if (stored) {
    const match = USER_COLORS.find((c) => c.bg.toLowerCase() === stored);
    if (match) return match;
  }
  // Deterministic fallback: derive from the user id (or name hash if no id).
  const id = user?.id ?? 0;
  return USER_COLORS[Math.abs(id) % USER_COLORS.length];
}

/** 2-letter initials for a display name ("Sara Ali" → "SA", "Mohamed" → "MO"). */
export function initials(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}
