/**
 * Helpers for mapping an approved Meta template's body variables ({{1}}, {{2}}, …)
 * to CSV columns stored on phonebook contacts.
 *
 * CSV import keeps the standard columns in their own fields and every other
 * column in `phonebook_contacts.data` (e.g. {"order_id": "A-1042"}). These
 * helpers are shared by the server (validation, per-contact resolution) and the
 * client (dropdown options) so both agree on what a column is called and what
 * value it resolves to.
 */

/** Columns that csv import handles explicitly and never stores in `data`. */
export const STANDARD_CSV_COLUMNS = [
  "phone_number",
  "name",
  "email",
  "header",
  "body",
  "footer",
  "message_type",
  "media_url",
  "button1_text",
  "button1_type",
  "button1_value",
  "button1_id",
  "button2_text",
  "button2_type",
  "button2_value",
  "button2_id",
  "button3_text",
  "button3_type",
  "button3_value",
  "button3_id",
] as const;

/** Standard columns that are offered as template-variable sources. */
export const MAPPABLE_STANDARD_COLUMNS = ["name", "email", "phone_number"] as const;

const MAX_CUSTOM_COLUMNS = 50;
const MAX_VALUE_LENGTH = 1000;

/**
 * CSV headers arrive from PapaParse already lowercased with spaces turned into
 * underscores; this keeps the same shape for anything coming back from the UI
 * or the database.
 */
export function normalizeColumnName(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
}

export function isStandardCsvColumn(column: string): boolean {
  return (STANDARD_CSV_COLUMNS as readonly string[]).includes(normalizeColumnName(column));
}

/**
 * Pull the non-standard columns out of a parsed CSV row, trimmed and bounded so
 * one row cannot bloat the contact record.
 */
export function extractCustomColumns(row: Record<string, unknown>): Record<string, string> {
  const custom: Record<string, string> = {};
  let count = 0;

  for (const [rawKey, rawValue] of Object.entries(row ?? {})) {
    const key = normalizeColumnName(rawKey);
    if (!key || isStandardCsvColumn(key)) continue;
    if (rawValue === null || rawValue === undefined) continue;

    const value = String(rawValue).trim();
    if (!value) continue;

    custom[key] = value.length > MAX_VALUE_LENGTH ? value.slice(0, MAX_VALUE_LENGTH) : value;
    count += 1;
    if (count >= MAX_CUSTOM_COLUMNS) break;
  }

  return custom;
}

/** Unique body-variable indexes, ascending: "Hi {{1}} {{2}} {{1}}" → [1, 2]. */
export function templateVariableIndexes(body: string | null | undefined): number[] {
  const matches = String(body ?? "").match(/\{\{\s*(\d+)\s*\}\}/g) ?? [];
  const indexes = new Set<number>();
  for (const match of matches) {
    const digits = match.replace(/[^\d]/g, "");
    const index = parseInt(digits, 10);
    if (Number.isFinite(index) && index > 0) indexes.add(index);
  }
  return Array.from(indexes).sort((a, b) => a - b);
}

export interface ContactColumnSource {
  phone?: string | null;
  name?: string | null;
  email?: string | null;
  data?: unknown;
}

function customFieldsOf(contact: ContactColumnSource): Record<string, unknown> {
  const raw = contact?.data;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as Record<string, unknown>;
}

/**
 * Value a contact would contribute to a mapped column. Standard fields resolve
 * to their own row values, everything else to `data[column]`.
 */
export function resolveContactColumn(
  contact: ContactColumnSource,
  column: string
): string {
  const key = normalizeColumnName(column);

  if (key === "name") return String(contact?.name ?? "").trim();
  if (key === "email") return String(contact?.email ?? "").trim();
  if (key === "phone_number" || key === "phone") return String(contact?.phone ?? "").trim();

  const value = customFieldsOf(contact)[key];
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

/**
 * Columns offered in the Send page dropdowns: the standard ones first, then the
 * header names recorded on the phonebook plus any keys found on its contacts
 * (so a phonebook fed by several CSVs still offers every column).
 */
export function collectMappableColumns(
  csvColumns: unknown,
  contacts: ContactColumnSource[]
): string[] {
  const custom: string[] = [];
  const seen = new Set<string>();

  const add = (raw: unknown) => {
    const column = normalizeColumnName(raw);
    if (!column || isStandardCsvColumn(column) || seen.has(column)) return;
    seen.add(column);
    custom.push(column);
  };

  if (Array.isArray(csvColumns)) csvColumns.forEach(add);
  for (const contact of contacts ?? []) {
    for (const key of Object.keys(customFieldsOf(contact))) add(key);
  }

  return [...MAPPABLE_STANDARD_COLUMNS, ...custom];
}

export interface MappedParamsResult {
  /** Positional values in template-variable order; "" where the contact has no value. */
  params: string[];
  /** Variables the contact could not fill, used to build the per-contact error. */
  missing: { index: number; column: string }[];
}

/**
 * Resolve one contact's template parameters from a `{"1": "name"}` style
 * mapping. Empty values are reported instead of silently sending a broken
 * Meta template (Meta rejects empty parameters).
 */
export function buildMappedParams(
  variables: number[],
  mapping: Record<string, string>,
  contact: ContactColumnSource
): MappedParamsResult {
  const params: string[] = [];
  const missing: { index: number; column: string }[] = [];

  for (const index of variables) {
    const column = normalizeColumnName(mapping[String(index)]);
    const value = column ? resolveContactColumn(contact, column) : "";
    if (!value) {
      missing.push({ index, column: column || "unknown" });
      params.push("");
    } else {
      params.push(value);
    }
  }

  return { params, missing };
}

/** Normalize a client-supplied mapping into `{"1": "name"}` with clean keys/values. */
export function normalizeTemplateMapping(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const normalized: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    const index = parseInt(String(rawKey).replace(/[^\d]/g, ""), 10);
    if (!Number.isFinite(index) || index <= 0) continue;
    const column = normalizeColumnName(rawValue);
    if (!column) continue;
    normalized[String(index)] = column;
  }
  return normalized;
}
