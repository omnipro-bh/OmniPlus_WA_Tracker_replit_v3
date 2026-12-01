/**
 * Channel types a plan may create (plans.allowed_channel_types).
 *
 * - `whapi` — QR / WhatsApp-Web style connection (the original transport).
 * - `waia`  — WhatsApp Coexistence (Meta signup, hosted onboarding).
 *
 * Shared by server (creation guards) and client (button gating, plan editor,
 * pricing page) so both sides normalize the value the same way.
 */

export type ChannelProvider = "whapi" | "waia";

export const CHANNEL_PROVIDERS: ChannelProvider[] = ["whapi", "waia"];

export const CHANNEL_PROVIDER_LABELS: Record<ChannelProvider, string> = {
  whapi: "QR connection",
  waia: "WhatsApp Coexistence",
};

/** What a plan without an explicit value gets: the original transport only. */
export const DEFAULT_ALLOWED_CHANNEL_TYPES: ChannelProvider[] = ["whapi"];

/**
 * Normalize the stored JSONB value. Anything missing, empty, or containing only
 * unknown entries falls back to `["whapi"]` for backwards compatibility.
 */
export function normalizeAllowedChannelTypes(raw: unknown): ChannelProvider[] {
  if (!Array.isArray(raw)) return [...DEFAULT_ALLOWED_CHANNEL_TYPES];
  const seen = new Set<ChannelProvider>();
  for (const value of raw) {
    const id = String(value).trim().toLowerCase();
    if (id === "whapi" || id === "waia") seen.add(id);
  }
  const normalized = CHANNEL_PROVIDERS.filter((id) => seen.has(id));
  return normalized.length ? normalized : [...DEFAULT_ALLOWED_CHANNEL_TYPES];
}

/** Does this plan allow creating a channel of that provider? */
export function planAllowsProvider(
  plan: { allowedChannelTypes?: unknown } | null | undefined,
  provider: ChannelProvider
): boolean {
  return normalizeAllowedChannelTypes(plan?.allowedChannelTypes).includes(provider);
}

/** Short label for the pricing page: "QR only", "Coexistence only", "Both". */
export function channelTypesSummary(raw: unknown): string {
  const allowed = normalizeAllowedChannelTypes(raw);
  const whapi = allowed.includes("whapi");
  const waia = allowed.includes("waia");
  if (whapi && waia) return "Both";
  if (waia) return "Coexistence only";
  return "QR only";
}

/** Human sentence used in the "upgrade" error and tooltips. */
export function channelTypeUpgradeMessage(provider: ChannelProvider): string {
  if (provider === "waia") {
    return "Your current plan does not support WhatsApp Coexistence channels. Please upgrade.";
  }
  return "Your current plan does not support QR channels. Please upgrade.";
}
