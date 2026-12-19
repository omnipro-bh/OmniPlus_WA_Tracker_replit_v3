/**
 * Grouped booking import ("Import All").
 *
 * One file (JSON or CSV) can carry the full booking hierarchy:
 * Service Groups -> Services (booking departments) -> Providers (booking staff)
 * -> Time Slots (booking staff slots). Relationships are resolved by name
 * (or by zero-based index for providers/slots). Missing service groups are
 * auto-created on import; missing service/provider references are rejected.
 *
 * Shared by the client (file parsing + preview) and the server (request
 * normalization), so both sides agree on accepted keys and aliases.
 */

export interface GroupedImportServiceGroup {
  name: string;
  description?: string;
}

export interface GroupedImportService {
  name: string;
  description?: string;
  serviceGroup?: string;
}

export interface GroupedImportProvider {
  name: string;
  description?: string;
  phone?: string;
  email?: string;
  /** Name of the service (booking department) this provider belongs to. */
  service?: string;
  /** Zero-based index into the `services` array. */
  serviceIndex?: number;
}

export interface GroupedImportTimeSlot {
  day: string | number;
  /** Resolved 0=Sunday..6=Saturday when the day is known at parse time. */
  dayOfWeek?: number;
  startTime: string;
  endTime: string;
  duration?: string | number;
  capacity?: string | number;
  /** Name of the provider (booking staff) this slot belongs to. */
  provider?: string;
  /** Zero-based index into the `providers` array. */
  providerIndex?: number;
}

export interface GroupedImportTimeSlotLabel {
  /** Custom label shown to users, e.g. "السبت". */
  name: string;
  /** Canonical day key, e.g. "Saturday" or 6. */
  day: string | number;
  /** Name of the service group whose slot labels are updated. */
  serviceGroup?: string;
}

export interface TimeSlotLabelGroupContext {
  /** Explicit `serviceGroup` on the label row, if any. */
  rowGroupName?: string;
  /** Distinct Service Group names referenced anywhere in the import. */
  importedGroupNames: string[];
  /** Whether the request selected a Service Group (`serviceId`) in the UI. */
  hasSelectedGroup: boolean;
  /** How many Service Groups the user owned before this import. */
  existingGroupCount: number;
}

export type TimeSlotLabelGroupTarget =
  | { kind: "row"; groupName: string }
  | { kind: "imported"; groupName: string }
  | { kind: "selected" }
  | { kind: "onlyExisting" }
  | { kind: "error"; message: string };

/**
 * Decide which Service Group a `timeSlotLabel` row updates.
 *
 * Priority: the row's own `serviceGroup`, then the single Service Group the
 * import itself defines/references (a fresh 4-level import with labels but no
 * `serviceGroup` column and no selected Service Group), then the explicitly
 * selected Service Group, then the user's only existing Service Group.
 * Anything else is ambiguous and rejected with guidance.
 */
export function resolveTimeSlotLabelGroupTarget(
  ctx: TimeSlotLabelGroupContext,
): TimeSlotLabelGroupTarget {
  const rowGroup = (ctx.rowGroupName || "").trim();
  if (rowGroup) return { kind: "row", groupName: rowGroup };
  if (ctx.importedGroupNames.length === 1) {
    return { kind: "imported", groupName: ctx.importedGroupNames[0] };
  }
  if (ctx.hasSelectedGroup) return { kind: "selected" };
  if (ctx.importedGroupNames.length > 1) {
    return {
      kind: "error",
      message:
        "Service group is required (multiple service groups are imported; add serviceGroup to each label row or select a Service Group)",
    };
  }
  if (ctx.existingGroupCount === 1) return { kind: "onlyExisting" };
  return {
    kind: "error",
    message:
      ctx.existingGroupCount > 1
        ? "Service group is required (multiple Service Groups exist; select a Service Group or add serviceGroup to the label rows)"
        : "Service group is required (add serviceGroup to the label rows or select a Service Group)",
  };
}

export interface GroupedImportData {
  serviceGroups: GroupedImportServiceGroup[];
  services: GroupedImportService[];
  providers: GroupedImportProvider[];
  timeSlots: GroupedImportTimeSlot[];
  timeSlotLabels: GroupedImportTimeSlotLabel[];
}

type SectionKey = keyof GroupedImportData;
type UnknownRecord = Record<string, unknown>;

const INVISIBLE_MATCH_CHARS = /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const ARABIC_DIACRITICS = /[\u064B-\u065F\u0670\u06D6-\u06ED]/g;
const WHITESPACE_RUN = /[\s\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+/g;

/**
 * Normalize a name/label for matching across CSV, JSON, and the database.
 * Handles Unicode composition, Arabic diacritics/tatweel, invisible bidi/zero-width
 * characters, BOM, non-breaking spaces, and case differences.
 */
export function normalizeImportMatchKey(value: string): string {
  return value
    .normalize("NFKC")
    .replace(INVISIBLE_MATCH_CHARS, "")
    .replace(/\u0640/g, "")
    .replace(ARABIC_DIACRITICS, "")
    .replace(WHITESPACE_RUN, " ")
    .trim()
    .toLowerCase();
}

const DAY_NAME_TO_NUMBER: Record<string, number> = {
  // English full names
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3,
  thursday: 4, friday: 5, saturday: 6,
  // English short names
  sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, weds: 3,
  thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6,
  su: 0, mo: 1, tu: 2, we: 3, th: 4, fr: 5, sa: 6,
  // Arabic day names (with/without hamza and common spelling variants)
  "الأحد": 0, "الاحد": 0, "أحد": 0, "احد": 0,
  "الاثنين": 1, "الاتنين": 1, "الإثنين": 1, "إثنين": 1,
  "الأثنين": 1, "أثنين": 1, "اثنين": 1, "تنين": 1,
  "الثلاثاء": 2, "الثلاثا": 2, "ثلاثاء": 2, "ثلاثا": 2,
  "الأربعاء": 3, "الاربعاء": 3, "أربعاء": 3, "اربعاء": 3, "الاربعا": 3, "الاربع": 3,
  "الخميس": 4, "خميس": 4,
  "الجمعة": 5, "الجمعه": 5, "جمعة": 5, "جمعه": 5,
  "السبت": 6, "سبت": 6,
};

/** Resolve a day value (English/Arabic name or 0-6) to 0=Sunday..6=Saturday. */
export function parseDayOfWeek(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 && value <= 6 ? value : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const asciiDigits = trimmed
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));
  const key = normalizeImportMatchKey(asciiDigits)
    .replace(/^يوم\s*/, "")
    .replace(/^day\s+/, "")
    // Tolerate trailing punctuation/brackets such as "السبت." or "(Sunday)".
    .replace(/^[(\[]+/, "")
    .replace(/[)\]]+$/, "")
    .replace(/[.!?،,;:]+$/g, "")
    .trim();
  if (!key) return null;
  if (/^\d+$/.test(key)) {
    const numeric = Number(key);
    return numeric >= 0 && numeric <= 6 ? numeric : null;
  }
  return DAY_NAME_TO_NUMBER[key] ?? null;
}

/**
 * Resolve the weekday for a `timeSlotLabel` row. Falls back to parsing the
 * label name itself when the row's `day` is missing/unrecognized, so a labels
 * list such as `[{ name: "السبت" }, { name: "الأحد" }, ...]` still maps each
 * Arabic weekday label to its day.
 */
export function resolveTimeSlotLabelDay(row: {
  name?: unknown;
  day?: unknown;
}): number | null {
  return parseDayOfWeek(row.day) ?? parseDayOfWeek(row.name);
}

/** Canonical English weekday names, indexed 0=Sunday..6=Saturday. */
export const DEFAULT_DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/** Build a custom label -> day lookup from imported `timeSlotLabel` rows. */
export function buildTimeSlotLabelDayMap(
  labels: GroupedImportTimeSlotLabel[]
): Map<string, number> {
  const map = new Map<string, number>();
  for (const label of labels) {
    const name = typeof label.name === "string" ? label.name.trim() : "";
    const day = resolveTimeSlotLabelDay(label);
    if (!name || day === null) continue;
    const key = normalizeImportMatchKey(name);
    if (!key) continue;
    const existing = map.get(key);
    if (existing === undefined) {
      map.set(key, day);
    } else if (existing !== day) {
      // The same label points at two different days; do not guess globally.
      map.delete(key);
    }
  }
  return map;
}

/** Resolve a slot day from a canonical key or an imported custom label. */
export function resolveTimeSlotDay(
  value: unknown,
  labels: GroupedImportTimeSlotLabel[] = []
): number | null {
  const direct = parseDayOfWeek(value);
  if (direct !== null) return direct;
  if (typeof value !== "string") return null;
  const key = normalizeImportMatchKey(value);
  if (!key) return null;
  return buildTimeSlotLabelDayMap(labels).get(key) ?? null;
}

/** Find a day by matching a value against a 7-entry slot label array. */
export function findTimeSlotLabelDay(
  value: unknown,
  labels: Array<string | null | undefined> | null | undefined
): number | null {
  if (!labels || typeof value !== "string") return null;
  const wanted = normalizeImportMatchKey(value);
  if (!wanted) return null;
  for (let day = 0; day < labels.length && day < 7; day++) {
    const label = labels[day];
    if (typeof label === "string" && normalizeImportMatchKey(label) === wanted) return day;
  }
  return null;
}

/** Fill in `dayOfWeek` on time slots using imported custom labels. */
function finalizeGroupedImport(data: GroupedImportData): GroupedImportData {
  const labelMap = buildTimeSlotLabelDayMap(data.timeSlotLabels);
  for (const slot of data.timeSlots) {
    if (slot.dayOfWeek !== undefined) continue;
    const direct = parseDayOfWeek(slot.day);
    const custom =
      typeof slot.day === "string" ? labelMap.get(normalizeImportMatchKey(slot.day)) : undefined;
    const resolved = custom ?? direct;
    if (resolved !== null && resolved !== undefined) slot.dayOfWeek = resolved;
  }
  return data;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pick(record: UnknownRecord, keys: string[]): unknown {
  const byKey = new Map<string, unknown>();
  for (const [key, value] of Object.entries(record)) {
    byKey.set(canonicalHeader(key), value);
  }
  for (const key of keys) {
    const value = byKey.get(canonicalHeader(key));
    if (value !== undefined && value !== null && value !== "") return value;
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

function normalizeServiceGroupRow(raw: unknown): GroupedImportServiceGroup {
  if (!isRecord(raw)) return { name: "" };
  return omitUndefined({
    name:
      toText(pick(raw, [
        "name", "serviceGroup", "service_group", "serviceGroupName", "service_group_name",
        "group", "groupName", "group_name",
      ])) ?? "",
    description: toText(pick(raw, ["description", "desc", "details"])),
  });
}

function normalizeServiceRow(raw: unknown, fallbackGroup?: string): GroupedImportService {
  if (!isRecord(raw)) return { name: "" };
  return omitUndefined({
    name:
      toText(pick(raw, [
        "name", "service", "serviceName", "service_name",
        "department", "departmentName", "department_name",
      ])) ?? "",
    description: toText(pick(raw, ["description", "desc", "details"])),
    serviceGroup:
      toText(pick(raw, [
        "serviceGroup", "service_group", "serviceGroupName", "service_group_name",
        "group", "groupName", "group_name",
      ])) ?? fallbackGroup,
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
    description: toText(pick(raw, ["description", "desc", "details"])),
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
  const dayValue = pick(raw, ["day", "dayOfWeek", "day_of_week", "weekday", "dayName", "dayLabel"]);
  const day =
    typeof dayValue === "number" ? dayValue : (toText(dayValue) ?? "");
  return omitUndefined({
    day,
    startTime: toText(pick(raw, ["startTime", "starttime", "start_time", "start", "from", "fromTime", "startAt"])) ?? "",
    endTime: toText(pick(raw, ["endTime", "endtime", "end_time", "end", "to", "toTime", "endAt"])) ?? "",
    duration: (() => {
      const value = pick(raw, ["duration", "slotDuration", "slotduration", "slot_duration", "minutes", "interval"]);
      if (typeof value === "number") return value;
      return toText(value);
    })(),
    capacity: (() => {
      const value = pick(raw, ["capacity", "slots", "max", "maxCapacity"]);
      if (typeof value === "number") return value;
      return toText(value);
    })(),
    provider:
      toText(pick(raw, [
        "provider", "providerName", "provider_name",
        "staff", "staffName", "staff_name", "doctor", "doctorName",
      ])) ?? fallbackProvider,
    providerIndex: toInteger(pick(raw, ["providerIndex", "provider_index", "staffIndex", "staff_index"])),
  });
}

function normalizeTimeSlotLabelRow(
  raw: unknown,
  fallbackGroup?: string
): GroupedImportTimeSlotLabel {
  if (!isRecord(raw)) return { name: "", day: "" };
  const dayValue = pick(raw, ["day", "dayOfWeek", "day_of_week", "weekday", "dayName", "dayLabel"]);
  const day = typeof dayValue === "number" ? dayValue : (toText(dayValue) ?? "");
  return omitUndefined({
    name:
      toText(pick(raw, [
        "name", "label", "timeSlotLabel", "time_slot_label", "timeSlotLabelName",
        "slotLabel", "slot_label", "customLabel", "labelName", "customName",
      ])) ?? "",
    day,
    serviceGroup:
      toText(pick(raw, [
        "serviceGroup", "service_group", "serviceGroupName", "service_group_name",
        "group", "groupName", "group_name", "parentGroup", "parentServiceGroup",
      ])) ?? fallbackGroup,
  });
}

function findSectionEntry(
  root: UnknownRecord,
  keys: string[],
  label: string,
): { value: unknown[] } {
  const actualByNormalized = new Map<string, string>();
  for (const key of Object.keys(root)) {
    actualByNormalized.set(canonicalHeader(key), key);
  }
  let key: string | undefined;
  for (const candidate of keys) {
    const actual = actualByNormalized.get(canonicalHeader(candidate));
    if (actual !== undefined) { key = actual; break; }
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
    throw new Error('The file must contain a JSON object with "serviceGroups", "services", "providers", and "timeSlots".');
  }
  const rawGroups = findSectionEntry(raw, ["serviceGroups", "service_groups", "groups"], "serviceGroups").value;
  const rawServices = findSectionEntry(raw, ["services", "departments"], "services").value;
  const rawProviders = findSectionEntry(raw, ["providers", "staff"], "providers").value;
  const rawTimeSlots = findSectionEntry(raw, ["timeSlots", "time_slots", "slots"], "timeSlots").value;
  const rawTimeSlotLabels = findSectionEntry(
    raw,
    ["timeSlotLabels", "time_slot_labels", "slotLabels", "slot_labels"],
    "timeSlotLabels"
  ).value;

  const serviceGroups: GroupedImportServiceGroup[] = [];
  const pendingServices: Array<{ raw: unknown; fallbackGroup?: string }> = [];
  const pendingProviders: Array<{ raw: unknown; fallbackService?: string }> = [];
  const pendingTimeSlots: Array<{ raw: unknown; fallbackProvider?: string }> = [];
  const pendingTimeSlotLabels: Array<{ raw: unknown; fallbackGroup?: string }> = [];

  // 1. Service Groups (top-level), collecting nested services and labels.
  for (const rawGroup of rawGroups) {
    const group = normalizeServiceGroupRow(rawGroup);
    serviceGroups.push(group);
    if (isRecord(rawGroup)) {
      const nested = pick(rawGroup, ["services", "departments"]);
      if (Array.isArray(nested)) {
        for (const nestedService of nested) {
          pendingServices.push({ raw: nestedService, fallbackGroup: group.name || undefined });
        }
      }
      const nestedLabels = pick(rawGroup, [
        "timeSlotLabels", "time_slot_labels", "slotLabels", "slot_labels",
      ]);
      if (Array.isArray(nestedLabels)) {
        for (const nestedLabel of nestedLabels) {
          pendingTimeSlotLabels.push({ raw: nestedLabel, fallbackGroup: group.name || undefined });
        }
      }
    }
  }
  for (const rawService of rawServices) {
    pendingServices.push({ raw: rawService });
  }
  for (const rawLabel of rawTimeSlotLabels) {
    pendingTimeSlotLabels.push({ raw: rawLabel });
  }

  // 2. Services, collecting nested providers.
  const services: GroupedImportService[] = [];
  for (const entry of pendingServices) {
    const service = normalizeServiceRow(entry.raw, entry.fallbackGroup);
    services.push(service);
    if (isRecord(entry.raw)) {
      const nested = pick(entry.raw, ["providers", "staff"]);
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

  // 3. Providers, collecting nested time slots.
  const providers: GroupedImportProvider[] = [];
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

  // 4. Time Slots.
  const timeSlots: GroupedImportTimeSlot[] = [];
  for (const entry of pendingTimeSlots) {
    timeSlots.push(normalizeTimeSlotRow(entry.raw, entry.fallbackProvider));
  }

  // 5. Custom time-slot labels (day -> label) for service groups.
  const timeSlotLabels: GroupedImportTimeSlotLabel[] = [];
  for (const entry of pendingTimeSlotLabels) {
    timeSlotLabels.push(normalizeTimeSlotLabelRow(entry.raw, entry.fallbackGroup));
  }

  return finalizeGroupedImport({ serviceGroups, services, providers, timeSlots, timeSlotLabels });
}

function mapSectionType(value: string): SectionKey | null {
  const normalized = normalizeImportMatchKey(value).replace(/[\s_-]+/g, "");
  if (["servicegroup", "servicegroups", "group", "groups"].includes(normalized)) return "serviceGroups";
  if (["service", "services", "department", "departments"].includes(normalized)) return "services";
  if (["provider", "providers", "staff", "staffmember", "staffmembers"].includes(normalized)) return "providers";
  if ([
    "timeslotlabel", "timeslotlabels", "timeslotlabelrow", "timeslotlabelrows",
    "slotlabel", "slotlabels", "daylabel", "daylabels", "customlabel", "customlabels",
  ].includes(normalized)) {
    return "timeSlotLabels";
  }
  if (["slot", "slots", "timeslot", "timeslots", "availability"].includes(normalized)) return "timeSlots";
  return null;
}

function sectionHeaderLabel(cell: string): string {
  return cell
    .trim()
    .replace(/^#\s*/, "")
    .replace(/[:：]\s*$/, "")
    .replace(/^\[+/, "")
    .replace(/\]+$/, "")
    .trim();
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
  return header
    .normalize("NFKC")
    .replace(INVISIBLE_MATCH_CHARS, "")
    .replace(/[\s_-]+/g, "")
    .trim()
    .toLowerCase();
}

function readCell(cells: Record<string, string>, aliases: string[]): string | undefined {
  for (const alias of aliases) {
    const value = cells[canonicalHeader(alias)];
    if (value !== undefined && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function hasHeader(cells: Record<string, string>, aliases: string[]): boolean {
  return aliases.some((alias) => cells[canonicalHeader(alias)] !== undefined);
}

function mapServiceGroupCells(cells: Record<string, string>): GroupedImportServiceGroup {
  return omitUndefined({
    name: readCell(cells, [
      "name", "servicegroup", "servicegroupname", "group", "groupname", "title",
    ]) ?? "",
    description: readCell(cells, ["description", "desc", "details"]),
  });
}

function mapServiceCells(cells: Record<string, string>): GroupedImportService {
  return omitUndefined({
    name: readCell(cells, [
      "name", "service", "servicename", "department", "departmentname", "title",
    ]) ?? "",
    description: readCell(cells, ["description", "desc", "details"]),
    serviceGroup: readCell(cells, [
      "servicegroup", "servicegroupname", "group", "groupname", "branch", "parentgroup",
    ]),
  });
}

function mapProviderCells(cells: Record<string, string>): GroupedImportProvider {
  return omitUndefined({
    name: readCell(cells, [
      "name", "provider", "providername", "staff", "staffname", "doctor", "title",
    ]) ?? "",
    description: readCell(cells, ["description", "desc", "details"]),
    phone: readCell(cells, ["phone", "phonenumber", "tel", "telephone", "mobile"]),
    email: readCell(cells, ["email", "emailaddress", "mail", "e-mail"]),
    service: readCell(cells, [
      "service", "servicename", "department", "departmentname",
    ]),
    serviceIndex: toInteger(readCell(cells, ["serviceindex", "serviceno"])),
  });
}

function mapTimeSlotCells(cells: Record<string, string>): GroupedImportTimeSlot {
  const providerAliases = ["provider", "providername", "staff", "staffname", "doctor", "doctorname"];
  // In a compact CSV that has no provider column, allow `name` to name the provider.
  const provider = hasHeader(cells, providerAliases)
    ? readCell(cells, providerAliases)
    : readCell(cells, ["name"]);
  return omitUndefined({
    day: readCell(cells, ["day", "dayofweek", "weekday", "dayname", "daylabel"]) ?? "",
    startTime: readCell(cells, ["starttime", "start", "from", "fromtime", "startat"]) ?? "",
    endTime: readCell(cells, ["endtime", "end", "to", "totime", "endat"]) ?? "",
    duration: readCell(cells, ["duration", "slotduration", "minutes", "interval"]),
    capacity: readCell(cells, ["capacity", "slots", "max", "maxcapacity"]),
    provider,
    providerIndex: toInteger(readCell(cells, ["providerindex", "staffindex", "providerno"])),
  });
}

function mapTimeSlotLabelCells(cells: Record<string, string>): GroupedImportTimeSlotLabel {
  return omitUndefined({
    name: readCell(cells, [
      "name", "label", "timeslotlabel", "timeslotlabelname", "slotlabel",
      "customlabel", "labelname", "customname", "title",
    ]) ?? "",
    day: readCell(cells, ["day", "dayofweek", "weekday", "dayname", "daylabel"]) ?? "",
    serviceGroup: readCell(cells, [
      "servicegroup", "servicegroupname", "group", "groupname", "branch", "parentgroup",
    ]),
  });
}

function rowToCells(headers: string[], row: string[]): Record<string, string> {
  const cells: Record<string, string> = {};
  headers.forEach((header, index) => {
    cells[canonicalHeader(header)] = row[index] ?? "";
  });
  return cells;
}

/**
 * Parse a CSV that holds all grouped-import sections.
 *
 * Accepted layouts:
 * 1. Flat table with a `type` (or `section`) column whose values are
 *    serviceGroup / service / provider / timeSlot / timeSlotLabel.
 * 2. Section blocks introduced by a header row such as `[serviceGroups]`,
 *    `[services]`, `[providers]`, `[timeSlots]`, `[timeSlotLabels]`
 *    (or `Services:`, etc.), each followed by its own column header row.
 */
export function parseGroupedImportCsv(text: string): GroupedImportData {
  const rows = parseCsvRows(text);
  if (rows.length === 0) throw new Error("The file is empty.");

  const sectionHeaderFor = (row: string[]): SectionKey | null => {
    const nonEmpty = row.map((cell) => cell.trim()).filter(Boolean);
    if (nonEmpty.length !== 1) return null;
    return mapSectionType(sectionHeaderLabel(nonEmpty[0]));
  };

  const hasSectionHeaders = rows.some((row) => sectionHeaderFor(row) !== null);
  const result: GroupedImportData = {
    serviceGroups: [],
    services: [],
    providers: [],
    timeSlots: [],
    timeSlotLabels: [],
  };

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
        throw new Error(`Row ${i + 1}: Data must appear under a [serviceGroups], [services], [providers], [timeSlots], or [timeSlotLabels] section.`);
      }
      if (!headers) {
        headers = row.map(canonicalHeader);
        continue;
      }
      const cells = rowToCells(headers, row);
      if (currentSection === "serviceGroups") result.serviceGroups.push(mapServiceGroupCells(cells));
      else if (currentSection === "services") result.services.push(mapServiceCells(cells));
      else if (currentSection === "providers") result.providers.push(mapProviderCells(cells));
      else if (currentSection === "timeSlotLabels") result.timeSlotLabels.push(mapTimeSlotLabelCells(cells));
      else result.timeSlots.push(mapTimeSlotCells(cells));
    }
    return finalizeGroupedImport(result);
  }

  // Flat table: a type/section column is required.
  const headerRow = rows[0].map(canonicalHeader);
  const typeColumn = headerRow.find((header) =>
    ["type", "section", "recordtype", "kind", "rowtype"].includes(header)
  );
  if (!typeColumn) {
    throw new Error(
      'CSV must include a "type" column (serviceGroup, service, provider, timeSlot, timeSlotLabel) or section headers like [serviceGroups], [services], [providers], [timeSlots], and [timeSlotLabels].'
    );
  }

  for (let i = 1; i < rows.length; i++) {
    const cells = rowToCells(headerRow, rows[i]);
    const rawType = cells[typeColumn] ?? "";
    const section = mapSectionType(rawType);
    if (!section) {
      throw new Error(
        `Row ${i + 1}: Unknown type "${rawType.trim()}". Use serviceGroup, service, provider, timeSlot, or timeSlotLabel.`
      );
    }
    if (section === "serviceGroups") result.serviceGroups.push(mapServiceGroupCells(cells));
    else if (section === "services") result.services.push(mapServiceCells(cells));
    else if (section === "providers") result.providers.push(mapProviderCells(cells));
    else if (section === "timeSlotLabels") result.timeSlotLabels.push(mapTimeSlotLabelCells(cells));
    else result.timeSlots.push(mapTimeSlotCells(cells));
  }
  return finalizeGroupedImport(result);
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
  if (/\.json$/i.test(filename ?? "")) return parseGroupedImportJson(trimmed);

  // Section-block CSV can start with `[timeSlotLabels]` / `[serviceGroups]`,
  // so check for a known section header before treating `[` as JSON.
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (firstLine && !/["{}]/.test(firstLine)) {
    const cells = parseCsvRows(firstLine)[0] ?? [];
    const nonEmpty = cells.map((cell) => cell.trim()).filter(Boolean);
    if (nonEmpty.length === 1 && mapSectionType(sectionHeaderLabel(nonEmpty[0])) !== null) {
      return parseGroupedImportCsv(trimmed);
    }
  }

  const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[");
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
    serviceGroups: [
      { name: "Ara_service", description: "Arabic services" },
      { name: "Eng_Service", description: "English services" },
    ],
    services: [
      { name: "General Medicine", description: "Consultations", serviceGroup: "Eng_Service" },
      { name: "Dental", description: "Dental checkups", serviceGroup: "Eng_Service" },
    ],
    providers: [
      { name: "Dr. Abrar Haider", description: "General practitioner", phone: "1234567890", email: "abrar@example.com", service: "General Medicine" },
      { name: "Dr. Sara Ali", description: "Dental surgeon", service: "Dental" },
    ],
    timeSlots: [
      { provider: "Dr. Abrar Haider", day: "Sunday", startTime: "08:00", endTime: "23:00", duration: 30, capacity: 1 },
      { provider: "Dr. Sara Ali", day: "السبت", startTime: "09:00", endTime: "17:00", duration: 30, capacity: 2 },
    ],
    timeSlotLabels: [
      { name: "الأحد", day: "Sunday", serviceGroup: "Eng_Service" },
      { name: "السبت", day: "Saturday", serviceGroup: "Eng_Service" },
    ],
  },
  null,
  2
);

export const GROUPED_IMPORT_CSV_SAMPLE = [
  SAMPLE_CSV_HEADER.join(","),
  sampleCsvRow(["serviceGroup", "Ara_service", "Arabic services", "", "", "", "", "", "", "", "", "", ""]),
  sampleCsvRow(["serviceGroup", "Eng_Service", "English services", "", "", "", "", "", "", "", "", "", ""]),
  sampleCsvRow(["service", "General Medicine", "Consultations", "Eng_Service", "", "", "", "", "", "", "", "", ""]),
  sampleCsvRow(["service", "Dental", "Dental checkups", "Eng_Service", "", "", "", "", "", "", "", "", ""]),
  sampleCsvRow(["provider", "Dr. Abrar Haider", "General practitioner", "", "1234567890", "abrar@example.com", "General Medicine", "", "", "", "", "", ""]),
  sampleCsvRow(["provider", "Dr. Sara Ali", "Dental surgeon", "", "", "", "Dental", "", "", "", "", "", ""]),
  sampleCsvRow(["timeSlotLabel", "الأحد", "", "Eng_Service", "", "", "", "", "Sunday", "", "", "", ""]),
  sampleCsvRow(["timeSlotLabel", "السبت", "", "Eng_Service", "", "", "", "", "Saturday", "", "", "", ""]),
  sampleCsvRow(["timeSlot", "", "", "", "", "", "", "Dr. Abrar Haider", "Sunday", "08:00", "23:00", "30", "1"]),
  sampleCsvRow(["timeSlot", "", "", "", "", "", "", "Dr. Sara Ali", "السبت", "09:00", "17:00", "30", "2"]),
].join("\n");
