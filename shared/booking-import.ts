/**
 * Grouped booking import ("Import All").
 *
 * One file (JSON or CSV) can carry services (booking departments), providers
 * (booking staff), and time slots (booking staff slots). Relationships are
 * resolved by name or by zero-based index; when omitted, the item attaches to
 * the first service/provider created from the same file.
 *
 * Shared by the client (file parsing + preview) and the server (request
 * normalization), so both sides agree on accepted keys and aliases.
 */

export interface GroupedImportService {
  name: string;
  description?: string;
  serviceGroup?: string;
}

export interface GroupedImportProvider {
  name: string;
  phone?: string;
  email?: string;
  /** Name of the service (booking department) this provider belongs to. */
  service?: string;
  /** Zero-based index into the `services` array. */
  serviceIndex?: number;
}

export interface GroupedImportTimeSlot {
  day: string | number;
  startTime: string;
  endTime: string;
  duration?: string | number;
  capacity?: string | number;
  /** Name of the provider (booking staff) this slot belongs to. */
  provider?: string;
  /** Zero-based index into the `providers` array. */
  providerIndex?: number;
}

export interface GroupedImportData {
  services: GroupedImportService[];
  providers: GroupedImportProvider[];
  timeSlots: GroupedImportTimeSlot[];
}

type SectionKey = keyof GroupedImportData;
type UnknownRecord = Record<string, unknown>;

const DAY_NAME_TO_NUMBER: Record<string, number> = {
  // English full names
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3,
  thursday: 4, friday: 5, saturday: 6,
  // English short names
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
  // Arabic day names
  "الأحد": 0, "الاثنين": 1, "الثلاثاء": 2, "الأربعاء": 3,
  "الخميس": 4, "الجمعة": 5, "السبت": 6,
  // Arabic short/alternate forms
  "احد": 0, "اثنين": 1, "ثلاثاء": 2, "اربعاء": 3,
  "خميس": 4, "جمعة": 5, "سبت": 6,
};

/** Resolve a day value (English/Arabic name or 0-6) to 0=Sunday..6=Saturday. */
export function parseDayOfWeek(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 && value <= 6 ? value : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Check both the original (Arabic is case-less) and lowercase (English).
  if (DAY_NAME_TO_NUMBER[trimmed] !== undefined) return DAY_NAME_TO_NUMBER[trimmed];
  const lower = trimmed.toLowerCase();
  if (DAY_NAME_TO_NUMBER[lower] !== undefined) return DAY_NAME_TO_NUMBER[lower];
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    return numeric >= 0 && numeric <= 6 ? numeric : null;
  }
  return null;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pick(record: UnknownRecord, keys: string[]): unknown {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  // Case-insensitive fallback (e.g. "TimeSlots" vs "timeSlots").
  const wanted = new Set(keys.map((key) => key.toLowerCase()));
  for (const [key, value] of Object.entries(record)) {
    if (wanted.has(key.toLowerCase()) && value !== undefined && value !== null && value !== "") {
      return value;
    }
  }
  return undefined;
}

function toText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

function toInteger(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number") return Number.isInteger(value) ? value : undefined;
  const trimmed = String(value).trim();
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  return Number(trimmed);
}

function omitUndefined<T extends Record<string, unknown>>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (field !== undefined) out[key] = field;
  }
  return out as T;
}

function normalizeServiceRow(raw: unknown): GroupedImportService {
  if (!isRecord(raw)) return { name: "" };
  return omitUndefined({
    name:
      toText(pick(raw, [
        "name", "service", "serviceName", "service_name",
        "department", "departmentName", "department_name",
      ])) ?? "",
    description: toText(pick(raw, ["description", "desc", "details"])),
    serviceGroup: toText(pick(raw, ["serviceGroup", "service_group", "group", "groupName", "group_name"])),
  });
}

function normalizeProviderRow(raw: unknown, fallbackService?: string): GroupedImportProvider {
  if (!isRecord(raw)) return { name: "" };
  return omitUndefined({
    name:
      toText(pick(raw, [
        "name", "provider", "providerName", "provider_name",
        "staff", "staffName", "staff_name",
      ])) ?? "",
    phone: toText(pick(raw, ["phone", "phoneNumber", "phone_number", "tel", "telephone", "mobile"])),
    email: toText(pick(raw, ["email", "emailAddress", "email_address", "e-mail", "mail"])),
    service:
      toText(pick(raw, [
        "service", "serviceName", "service_name",
        "department", "departmentName", "department_name",
      ])) ?? fallbackService,
    serviceIndex: toInteger(pick(raw, ["serviceIndex", "service_index"])),
  });
}

function normalizeTimeSlotRow(raw: unknown, fallbackProvider?: string): GroupedImportTimeSlot {
  if (!isRecord(raw)) return { day: "", startTime: "", endTime: "" };
  const dayValue = pick(raw, ["day", "dayOfWeek", "day_of_week", "weekday"]);
  const day =
    typeof dayValue === "number" ? dayValue : (toText(dayValue) ?? "");
  return omitUndefined({
    day,
    startTime: toText(pick(raw, ["startTime", "starttime", "start_time", "start", "from"])) ?? "",
    endTime: toText(pick(raw, ["endTime", "endtime", "end_time", "end", "to"])) ?? "",
    duration: (() => {
      const value = pick(raw, ["duration", "slotDuration", "slotduration", "slot_duration", "minutes"]);
      if (typeof value === "number") return value;
      return toText(value);
    })(),
    capacity: (() => {
      const value = pick(raw, ["capacity", "slots", "max"]);
      if (typeof value === "number") return value;
      return toText(value);
    })(),
    provider:
      toText(pick(raw, [
        "provider", "providerName", "provider_name",
        "staff", "staffName", "staff_name", "doctor",
      ])) ?? fallbackProvider,
    providerIndex: toInteger(pick(raw, ["providerIndex", "provider_index", "staffIndex", "staff_index"])),
  });
}

function findSectionEntry(
  root: UnknownRecord,
  keys: string[],
  label: string,
): { value: unknown[] } {
  // Prefer an exact key, then fall back to case-insensitive matching.
  let key: string | undefined;
  for (const candidate of keys) {
    if (candidate in root) { key = candidate; break; }
  }
  if (key === undefined) {
    const lowered = new Set(keys.map((k) => k.toLowerCase()));
    key = Object.keys(root).find((k) => lowered.has(k.toLowerCase()));
  }
  if (key === undefined) return { value: [] };
  const value = root[key];
  if (value === undefined || value === null) return { value: [] };
  if (!Array.isArray(value)) {
    throw new Error(`"${label}" must be an array.`);
  }
  return { value };
}

/**
 * Normalize a grouped import payload (JSON object or the API request body).
 * Flattens nested `services[].providers` and `providers[].timeSlots` while
 * carrying the parent reference down, and accepts common key aliases.
 */
export function normalizeGroupedImport(raw: unknown): GroupedImportData {
  if (!isRecord(raw)) {
    throw new Error('The file must contain a JSON object with "services", "providers", and "timeSlots".');
  }
  const rawServices = findSectionEntry(raw, ["services", "departments"], "services").value;
  const rawProviders = findSectionEntry(raw, ["providers", "staff"], "providers").value;
  const rawTimeSlots = findSectionEntry(raw, ["timeSlots", "time_slots", "slots"], "timeSlots").value;

  const services: GroupedImportService[] = [];
  const providers: GroupedImportProvider[] = [];
  const timeSlots: GroupedImportTimeSlot[] = [];

  // Services first, collecting nested providers.
  const pendingProviders: Array<{ raw: unknown; fallbackService?: string }> = [];
  for (const rawService of rawServices) {
    const service = normalizeServiceRow(rawService);
    services.push(service);
    if (isRecord(rawService)) {
      const nested = pick(rawService, ["providers", "staff"]);
      if (Array.isArray(nested)) {
        for (const nestedProvider of nested) {
          pendingProviders.push({ raw: nestedProvider, fallbackService: service.name || undefined });
        }
      }
    }
  }
  for (const rawProvider of rawProviders) {
    pendingProviders.push({ raw: rawProvider });
  }

  // Providers next, collecting nested time slots.
  const pendingTimeSlots: Array<{ raw: unknown; fallbackProvider?: string }> = [];
  for (const entry of pendingProviders) {
    const provider = normalizeProviderRow(entry.raw, entry.fallbackService);
    providers.push(provider);
    if (isRecord(entry.raw)) {
      const nested = pick(entry.raw, ["timeSlots", "time_slots", "slots"]);
      if (Array.isArray(nested)) {
        for (const nestedSlot of nested) {
          pendingTimeSlots.push({ raw: nestedSlot, fallbackProvider: provider.name || undefined });
        }
      }
    }
  }
  for (const rawSlot of rawTimeSlots) {
    pendingTimeSlots.push({ raw: rawSlot });
  }
  for (const entry of pendingTimeSlots) {
    timeSlots.push(normalizeTimeSlotRow(entry.raw, entry.fallbackProvider));
  }

  return { services, providers, timeSlots };
}

function mapSectionType(value: string): SectionKey | null {
  const normalized = value.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (["service", "services", "department", "departments"].includes(normalized)) return "services";
  if (["provider", "providers", "staff", "staffmember", "staffmembers"].includes(normalized)) return "providers";
  if (["slot", "slots", "timeslot", "timeslots", "availability"].includes(normalized)) return "timeSlots";
  return null;
}

/** Parse CSV text into rows of cells (handles quotes, embedded commas/newlines, CRLF, BOM). */
export function parseCsvRows(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const char = clean[i];
    if (inQuotes) {
      if (char === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && clean[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
}

function canonicalHeader(header: string): string {
  return header.trim().toLowerCase().replace(/[\s_-]+/g, "");
}

function readCell(cells: Record<string, string>, aliases: string[]): string | undefined {
  for (const alias of aliases) {
    const value = cells[alias];
    if (value !== undefined && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function hasHeader(cells: Record<string, string>, aliases: string[]): boolean {
  return aliases.some((alias) => cells[alias] !== undefined);
}

function mapServiceCells(cells: Record<string, string>): GroupedImportService {
  return omitUndefined({
    name: readCell(cells, ["name", "service", "servicename", "department", "departmentname", "title"]) ?? "",
    description: readCell(cells, ["description", "desc", "details"]),
    serviceGroup: readCell(cells, ["servicegroup", "group", "groupname", "branch"]),
  });
}

function mapProviderCells(cells: Record<string, string>): GroupedImportProvider {
  return omitUndefined({
    name: readCell(cells, ["name", "provider", "providername", "staff", "staffname", "title"]) ?? "",
    phone: readCell(cells, ["phone", "phonenumber", "tel", "telephone", "mobile"]),
    email: readCell(cells, ["email", "emailaddress", "mail"]),
    service: readCell(cells, ["service", "servicename", "department", "departmentname"]),
    serviceIndex: toInteger(readCell(cells, ["serviceindex"])),
  });
}

function mapTimeSlotCells(cells: Record<string, string>): GroupedImportTimeSlot {
  const providerAliases = ["provider", "providername", "staff", "staffname", "doctor"];
  // In a compact CSV that has no provider column, allow `name` to name the provider.
  const provider = hasHeader(cells, providerAliases)
    ? readCell(cells, providerAliases)
    : readCell(cells, ["name"]);
  return omitUndefined({
    day: readCell(cells, ["day", "dayofweek", "weekday"]) ?? "",
    startTime: readCell(cells, ["starttime", "start", "from"]) ?? "",
    endTime: readCell(cells, ["endtime", "end", "to"]) ?? "",
    duration: readCell(cells, ["duration", "slotduration", "minutes"]),
    capacity: readCell(cells, ["capacity", "slots", "max"]),
    provider,
    providerIndex: toInteger(readCell(cells, ["providerindex", "staffindex"])),
  });
}

function rowToCells(headers: string[], row: string[]): Record<string, string> {
  const cells: Record<string, string> = {};
  headers.forEach((header, index) => {
    cells[header] = row[index] ?? "";
  });
  return cells;
}

/**
 * Parse a CSV that holds all three sections.
 *
 * Accepted layouts:
 * 1. Flat table with a `type` (or `section`) column whose values are
 *    service / provider / timeSlot.
 * 2. Section blocks introduced by a header row such as `[services]`,
 *    `[providers]`, `[timeSlots]` (or `Services:`, etc.), each followed by its
 *    own column header row.
 */
export function parseGroupedImportCsv(text: string): GroupedImportData {
  const rows = parseCsvRows(text);
  if (rows.length === 0) throw new Error("The file is empty.");

  const sectionHeaderFor = (row: string[]): SectionKey | null => {
    const nonEmpty = row.map((cell) => cell.trim()).filter(Boolean);
    if (nonEmpty.length !== 1) return null;
    const label = nonEmpty[0]
      .replace(/^\[/, "")
      .replace(/\]$/, "")
      .replace(/:$/, "")
      .trim();
    return mapSectionType(label);
  };

  const hasSectionHeaders = rows.some((row) => sectionHeaderFor(row) !== null);
  const result: GroupedImportData = { services: [], providers: [], timeSlots: [] };

  if (hasSectionHeaders) {
    let currentSection: SectionKey | null = null;
    let headers: string[] | null = null;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const section = sectionHeaderFor(row);
      if (section) {
        currentSection = section;
        headers = null;
        continue;
      }
      if (!currentSection) {
        throw new Error(`Row ${i + 1}: Data must appear under a [services], [providers], or [timeSlots] section.`);
      }
      if (!headers) {
        headers = row.map(canonicalHeader);
        continue;
      }
      const cells = rowToCells(headers, row);
      if (currentSection === "services") result.services.push(mapServiceCells(cells));
      else if (currentSection === "providers") result.providers.push(mapProviderCells(cells));
      else result.timeSlots.push(mapTimeSlotCells(cells));
    }
    return result;
  }

  // Flat table: a type/section column is required.
  const headerRow = rows[0].map(canonicalHeader);
  const typeColumn = headerRow.find((header) =>
    ["type", "section", "recordtype", "kind", "rowtype"].includes(header)
  );
  if (!typeColumn) {
    throw new Error(
      'CSV must include a "type" column (service, provider, timeSlot) or section headers like [services], [providers], and [timeSlots].'
    );
  }

  for (let i = 1; i < rows.length; i++) {
    const cells = rowToCells(headerRow, rows[i]);
    const rawType = cells[typeColumn] ?? "";
    const section = mapSectionType(rawType);
    if (!section) {
      throw new Error(
        `Row ${i + 1}: Unknown type "${rawType.trim()}". Use service, provider, or timeSlot.`
      );
    }
    if (section === "services") result.services.push(mapServiceCells(cells));
    else if (section === "providers") result.providers.push(mapProviderCells(cells));
    else result.timeSlots.push(mapTimeSlotCells(cells));
  }
  return result;
}

/** Parse JSON text containing the grouped import object. */
export function parseGroupedImportJson(text: string): GroupedImportData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("Invalid JSON file. Please check the file syntax.");
  }
  return normalizeGroupedImport(parsed);
}

/** Parse a single CSV or JSON file; format is detected from content/extension. */
export function parseGroupedImportFile(text: string, filename?: string): GroupedImportData {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed) throw new Error("The file is empty.");
  const looksJson =
    /\.json$/i.test(filename ?? "") || trimmed.startsWith("{") || trimmed.startsWith("[");
  return looksJson ? parseGroupedImportJson(trimmed) : parseGroupedImportCsv(trimmed);
}

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

const SAMPLE_CSV_HEADER = [
  "type", "name", "description", "serviceGroup", "phone", "email",
  "service", "provider", "day", "startTime", "endTime", "duration", "capacity",
];

const sampleCsvRow = (values: string[]) => values.map(csvCell).join(",");

export const GROUPED_IMPORT_JSON_SAMPLE = JSON.stringify(
  {
    services: [
      { name: "General Medicine", description: "Consultations" },
      { name: "Dental Care", description: "Dental checkups and treatment" },
    ],
    providers: [
      { name: "Dr. Abrar Haider", phone: "+1234567890", email: "abrar@example.com", service: "General Medicine" },
      { name: "Dr. Sara Ali", service: "Dental Care" },
    ],
    timeSlots: [
      { day: "Sunday", startTime: "08:00", endTime: "23:00", duration: 30, capacity: 1, provider: "Dr. Abrar Haider" },
      { day: "Monday", startTime: "09:00", endTime: "17:00", duration: 30, capacity: 2, provider: "Dr. Sara Ali" },
    ],
  },
  null,
  2
);

export const GROUPED_IMPORT_CSV_SAMPLE = [
  SAMPLE_CSV_HEADER.join(","),
  sampleCsvRow(["service", "General Medicine", "Consultations", "", "", "", "", "", "", "", "", "", ""]),
  sampleCsvRow(["service", "Dental Care", "Dental checkups and treatment", "", "", "", "", "", "", "", "", "", ""]),
  sampleCsvRow(["provider", "Dr. Abrar Haider", "", "", "+1234567890", "abrar@example.com", "General Medicine", "", "", "", "", "", ""]),
  sampleCsvRow(["provider", "Dr. Sara Ali", "", "", "", "", "Dental Care", "", "", "", "", "", ""]),
  sampleCsvRow(["timeSlot", "", "", "", "", "", "", "Dr. Abrar Haider", "Sunday", "08:00", "23:00", "30", "1"]),
  sampleCsvRow(["timeSlot", "", "", "", "", "", "", "Dr. Sara Ali", "Monday", "09:00", "17:00", "30", "2"]),
].join("\n");
