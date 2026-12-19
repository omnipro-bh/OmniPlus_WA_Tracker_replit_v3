/**
 * Provider picker rows for WhatsApp interactive list messages.
 *
 * The provider `description` is what the patient sees under the provider name.
 * When it is empty we fall back to the legacy `specialty` field, then to a
 * blank description. WhatsApp limits a row description to 72 characters, so
 * the display value is truncated while the full text stays in the database.
 */

export interface BookingProviderRowSource {
  id: number;
  name: string;
  description?: string | null;
  specialty?: string | null;
}

export interface BookingProviderListRow {
  id: string;
  title: string;
  description: string;
}

export const PROVIDER_ROW_DESCRIPTION_MAX = 72;

function displayText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Description shown under a provider name in a list row. */
export function providerListDescription(provider: BookingProviderRowSource): string {
  const text = displayText(provider.description) || displayText(provider.specialty);
  return text.slice(0, PROVIDER_ROW_DESCRIPTION_MAX);
}

/** Build `booking_staff_<id>` list rows for a provider picker. */
export function buildProviderListRows(
  providers: BookingProviderRowSource[]
): BookingProviderListRow[] {
  return providers.map((provider) => ({
    id: `booking_staff_${provider.id}`,
    title: provider.name,
    description: providerListDescription(provider),
  }));
}
