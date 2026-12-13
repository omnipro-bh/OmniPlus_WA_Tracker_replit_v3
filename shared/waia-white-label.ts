/**
 * White-label helpers for provider error text.
 *
 * The upstream connection service reports billing/trial failures with its own
 * brand, e.g. "Your free trial ended on 2026-12-12. Sending is paused. Add a
 * plan: https://app.waiaconnect.com/app/billing". Our tenants must never see
 * that: the platform is white-labelled, so end-user surfaces get a neutral
 * "contact your administrator" message instead. Admins still get the raw text
 * through the admin-only endpoints.
 */

/** Shown to end users when a channel is blocked by a provider billing problem. */
export const WAIA_NEUTRAL_BILLING_MESSAGE =
  "Sending is paused. Please contact your administrator to renew this channel.";

/**
 * Does this provider text describe a billing/trial/plan block (rather than a
 * transient delivery failure)? Such text must never reach an end user verbatim.
 */
export function isWaiaBillingError(text: string | null | undefined): boolean {
  const value = String(text ?? "");
  if (!value.trim()) return false;
  return /(waiaconnect|free\s+trial|trial\s+(?:has\s+)?(?:ended|expired|is\s+over)|billing|add\s+a\s+plan|payment\s+method|subscription\s+(?:has\s+)?(?:ended|expired|required)|insufficient\s+funds)/i.test(
    value
  );
}

/**
 * Strip vendor mentions and links from a provider message. URLs pointing at the
 * provider are removed entirely; the provider name is replaced with a neutral
 * description so a sentence stays readable.
 */
function scrubVendorMentions(text: string): string {
  return text
    // Drop any URL that points at the upstream provider's domain.
    .replace(/https?:\/\/[^\s)\]]*waiaconnect\.com[^\s)\]]*/gi, "")
    .replace(/\bwaiaconnect\b/gi, "the messaging service")
    .replace(/\bWAIA\b/g, "the messaging service")
    // Remove leftover empty brackets/spacing from a dropped link.
    .replace(/\(\s*\)/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();
}

/**
 * The end-user-safe version of a provider error.
 *
 * - Billing/trial text is replaced with {@link WAIA_NEUTRAL_BILLING_MESSAGE}.
 * - Other text is scrubbed of the provider name and provider URLs.
 * - `null` in, `null` out (so callers can leave optional columns untouched).
 */
export function publicProviderErrorText(
  text: string | null | undefined
): string | null {
  if (text == null) return null;
  const value = String(text).trim();
  if (!value) return null;
  if (isWaiaBillingError(value)) return WAIA_NEUTRAL_BILLING_MESSAGE;
  const scrubbed = scrubVendorMentions(value);
  return scrubbed || "Failed to send message";
}
