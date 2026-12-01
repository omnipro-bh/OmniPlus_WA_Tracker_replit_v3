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
 * one row cannot bloat the contact record. Columns already consumed elsewhere
 * (e.g. the chosen phone-number column) can be excluded.
 */
export function extractCustomColumns(
  row: Record<string, unknown>,
  excludeColumns: string[] = []
): Record<string, string> {
  const custom: Record<string, string> = {};
  const excluded = new Set(excludeColumns.map(normalizeColumnName));
  let count = 0;

  for (const [rawKey, rawValue] of Object.entries(row ?? {})) {
    const key = normalizeColumnName(rawKey);
    if (!key || isStandardCsvColumn(key) || excluded.has(key)) continue;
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

/** One template-variable source: a static string or a phonebook column. */
export type TemplateMappingEntry = {
  type: "static" | "column";
  value: string;
};

const MAX_STATIC_VALUE_LENGTH = 1024;

/**
 * Normalize a client-supplied mapping into numeric keys.
 *
 * Accepts the object form `{"1": {"type": "static", "value": "A-1042"}}` as well
 * as the earlier string form `{"1": "name"}` (treated as a column).
 */
export function normalizeTemplateMapping(raw: unknown): Record<string, TemplateMappingEntry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};

  const normalized: Record<string, TemplateMappingEntry> = {};

  for (const [rawKey, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    const index = parseInt(String(rawKey).replace(/[^\d]/g, ""), 10);
    if (!Number.isFinite(index) || index <= 0) continue;

    if (typeof rawValue === "string") {
      const column = normalizeColumnName(rawValue);
      if (column) normalized[String(index)] = { type: "column", value: column };
      continue;
    }

    if (rawValue && typeof rawValue === "object") {
      const source = rawValue as { type?: unknown; value?: unknown };
      const type: TemplateMappingEntry["type"] = source.type === "static" ? "static" : "column";
      const value =
        type === "static"
          ? String(source.value ?? "").trim().slice(0, MAX_STATIC_VALUE_LENGTH)
          : normalizeColumnName(source.value);
      if (value) normalized[String(index)] = { type, value };
    }
  }

  return normalized;
}

/**
 * Render a Meta template body for display (`messages.body`): replace each
 * `{{n}}` placeholder with the positional parameter. Missing values keep the
 * placeholder, so a FAILED row still shows which variable was absent.
 */
export function renderTemplateBody(
  body: string | null | undefined,
  params: Array<string | null | undefined> = []
): string {
  const template = String(body ?? "");
  return template.replace(/\{\{\s*(\d+)\s*\}\}/g, (match, digits: string) => {
    const index = parseInt(digits, 10);
    const value = params[index - 1];
    return value === null || value === undefined || String(value).trim() === ""
      ? match
      : String(value);
  });
}

/**
 * The outbound provider payload for a template send, stored on the message so
 * the Outbox can show exactly what was requested.
 */
export function buildWaiaTemplatePayload(input: {
  to: string;
  name: string;
  language?: string | null;
  params?: Array<string | null | undefined>;
}) {
  const params = input.params ?? [];
  const components = params.length
    ? [{ type: "body", parameters: params.map((text) => ({ type: "text", text: String(text ?? "") })) }]
    : [];

  return {
    to: String(input.to ?? "").replace(/[^0-9]/g, ""),
    type: "template" as const,
    template: {
      name: input.name,
      language: input.language || "en",
      components,
    },
  };
}

/**
 * Resolve one contact's template parameters from a normalized mapping. Static
 * entries apply to every contact; column entries read the contact's value and
 * report the variable as missing when the cell is empty.
 */
export function buildMappedParams(
  variables: number[],
  mapping: Record<string, TemplateMappingEntry>,
  contact: ContactColumnSource
): MappedParamsResult {
  const params: string[] = [];
  const missing: { index: number; column: string }[] = [];

  for (const index of variables) {
    const entry = mapping[String(index)];

    if (!entry) {
      missing.push({ index, column: "unmapped" });
      params.push("");
      continue;
    }

    if (entry.type === "static") {
      params.push(entry.value);
      continue;
    }

    const value = resolveContactColumn(contact, entry.value);
    if (!value) {
      missing.push({ index, column: entry.value });
      params.push("");
    } else {
      params.push(value);
    }
  }

  return { params, missing };
}
