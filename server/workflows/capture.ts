/**
 * Capture Settings → workflow variable bridge.
 *
 * Capture Settings (Start Capture / End Capture) historically stored clicked
 * button/list values only as raw click records in `context.capturedClicks`
 * (and later in the Data Capture table). Later message nodes render
 * `{{variable}}` from the workflow context, so those clicks were invisible to
 * templates.
 *
 * This module keeps the existing capture behaviour untouched and additionally
 * mirrors a captured selection into the workflow variable context under the
 * configured capture name (for example `service`, `provider`, `day`, ...).
 *
 * Pure helpers only — no Express, drizzle or whapi imports — so the live
 * webhook, sandbox Test Panel and web-chat paths all share the exact same
 * naming rules.
 */

import {
  RESERVED_CONTEXT_KEYS,
  VARIABLE_NAME_RE,
} from "@shared/workflow-validation";
import { resolveTemplate } from "./httpExecutor";

/** Keys that must never be written through a user-configured capture name. */
const UNSAFE_VARIABLE_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
  ...RESERVED_CONTEXT_KEYS,
]);

function isValidCaptureVariableName(name: string): boolean {
  return VARIABLE_NAME_RE.test(name) && !UNSAFE_VARIABLE_NAMES.has(name);
}

/** Candidate property names for a configured capture variable. */
const CAPTURE_NAME_KEYS = [
  "captureVariableName",
  "captureVariable",
  "captureVar",
  "captureName",
  "captureAs",
  "captureKey",
  "captureField",
  "captureTo",
  "variableName",
  "variable",
  "varName",
  "saveAs",
  "saveTo",
  "storeAs",
  "storeTo",
  "assignTo",
  "outputVariable",
  "outputName",
  "outputKey",
  "targetVariable",
  "contextVariable",
  "fieldName",
  "field",
  "captureFieldName",
  "captureProperty",
  "storeVariable",
  "saveVariable",
  "destinationVariable",
  "targetKey",
] as const;

/** Candidate container keys holding nested capture configuration. */
const CAPTURE_CONTAINER_KEYS = [
  "captureSettings",
  "captureSetting",
  "captureConfig",
  "capture",
  "dataCapture",
  "dataCollection",
  "captureMapping",
] as const;

/** Keys accepted inside a nested capture config (includes `name`/`as`). */
const NESTED_CAPTURE_NAME_KEYS = [
  ...CAPTURE_NAME_KEYS,
  "name",
  "as",
  "key",
  "target",
] as const;

export interface CaptureClick {
  buttonId: string;
  buttonTitle: string;
  timestamp: string;
  nodeId: string;
  /** Workflow variable the selection was mirrored into, when configured. */
  variableName?: string;
}

export interface CapturedSelectionInput {
  /** Source node that declared the clicked button/list row. */
  node?: any;
  nodeId?: string | null;
  buttonId?: string;
  buttonTitle?: string;
  /** Skip mirroring the title into a context variable (e.g. Save button). */
  mapVariable?: boolean;
  /** Override clock for deterministic tests. */
  timestamp?: string;
}

export interface CaptureRouteLike {
  kind: "ai" | "node";
  nodeId?: string;
  sourceId?: string;
  title?: string;
}

export interface CaptureSource {
  nodeId: string;
  node: any | null;
}

function normalizeVariableName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !isValidCaptureVariableName(trimmed)) return null;
  return trimmed;
}

function firstVariableName(
  obj: any,
  keys: readonly string[]
): string | null {
  if (!obj || typeof obj !== "object") return null;
  for (const key of keys) {
    const name = normalizeVariableName(obj[key]);
    if (name) return name;
  }
  return null;
}

/**
 * Find a named capture variable inside a node/option config. Supports the
 * flat aliases above plus nested `captureSettings: { variable: ... }` style
 * objects and option-id keyed mappings.
 */
function captureNameFromConfig(
  config: any,
  buttonId: string | undefined,
  nested: boolean
): string | null {
  if (!config || typeof config !== "object") return null;

  const direct = firstVariableName(
    config,
    nested ? NESTED_CAPTURE_NAME_KEYS : CAPTURE_NAME_KEYS
  );
  if (direct) return direct;

  // Map keyed by option id: { captureVariables: { row_dental: "service" } }
  const mapContainers = [
    config.captureVariables,
    config.captureMap,
    config.captureMapping,
    config.variableMap,
  ];
  if (buttonId) {
    for (const map of mapContainers) {
      if (map && typeof map === "object" && !Array.isArray(map)) {
        const mapped = normalizeVariableName(map[buttonId]);
        if (mapped) return mapped;
      }
    }
  }

  for (const containerKey of CAPTURE_CONTAINER_KEYS) {
    const container = config[containerKey];
    if (!container) continue;

    if (Array.isArray(container)) {
      // [{ buttonId|rowId|optionId|id: "row_x", variable: "service" }]
      const entry = container.find((item: any) => {
        if (!item || typeof item !== "object") return false;
        const id = item.buttonId ?? item.rowId ?? item.optionId ?? item.id;
        return !id || !buttonId || id === buttonId;
      });
      if (entry) {
        const nestedName = firstVariableName(entry, NESTED_CAPTURE_NAME_KEYS);
        if (nestedName) return nestedName;
      }
      continue;
    }

    if (typeof container === "object") {
      const nestedName = captureNameFromConfig(container, buttonId, true);
      if (nestedName) return nestedName;

      // { captureSettings: { options: { row_x: "service" } } }
      const optionsMap = container.options ?? container.fields;
      if (buttonId && optionsMap && typeof optionsMap === "object") {
        const mapped = normalizeVariableName(optionsMap[buttonId]);
        if (mapped) return mapped;
      }
      // { captureSettings: { variables: { row_x: "service" } } }
      const variablesMap = container.variables;
      if (buttonId && variablesMap && typeof variablesMap === "object") {
        const mapped = normalizeVariableName(variablesMap[buttonId]);
        if (mapped) return mapped;
      }
    }
  }

  return null;
}

/** Find the clicked option object inside an interactive node config. */
export function findCaptureOption(node: any, buttonId?: string): any | null {
  if (!node || !buttonId) return null;
  const config = node?.data?.config || {};

  const arrays: any[][] = [
    Array.isArray(config.buttons) ? config.buttons : [],
    Array.isArray(config.listRows) ? config.listRows : [],
    ...(Array.isArray(config.sections)
      ? config.sections.map((section: any) =>
          Array.isArray(section?.rows) ? section.rows : []
        )
      : []),
    ...(Array.isArray(config.cards)
      ? config.cards.map((card: any) =>
          Array.isArray(card?.buttons) ? card.buttons : []
        )
      : []),
  ];

  for (const items of arrays) {
    const match = items.find((item: any) => item?.id === buttonId);
    if (match) return match;
  }
  return null;
}

/**
 * Resolve the node that declared the clicked option.
 *
 * Legacy interactive nodes route via `sourceId`; AI-owned options route back
 * to the AI node itself (`nodeId`).
 */
export function resolveCaptureSource(
  definition: any,
  route: CaptureRouteLike | null | undefined
): CaptureSource {
  if (!route) return { nodeId: "", node: null };
  const sourceId =
    (route.kind === "ai" ? route.nodeId : route.sourceId || route.nodeId) || "";
  const nodes: any[] = Array.isArray(definition?.nodes) ? definition.nodes : [];
  const node = sourceId ? nodes.find((n: any) => n?.id === sourceId) || null : null;
  return { nodeId: sourceId, node };
}

/**
 * Resolve the workflow variable name configured for a captured selection.
 *
 * Precedence:
 *   1. option/button/row-level capture name
 *   2. node-level capture name (flat or nested Capture Settings)
 *   3. the existing Start Capture `captureSequenceName`, when it is already a
 *      valid variable identifier (e.g. `service`, `visit_type`)
 *   4. the active capture sequence name (`context.captureSequenceName`) while a
 *      capture is active, when it is a valid variable identifier
 */
export function resolveCaptureVariableName(
  node: any,
  buttonId?: string,
  activeSequenceName?: string | null
): string | null {
  const config = node?.data?.config || {};

  const option = findCaptureOption(node, buttonId);
  const optionName = captureNameFromConfig(option, buttonId, false);
  if (optionName) return optionName;

  const nodeName = captureNameFromConfig(config, buttonId, false);
  if (nodeName) return nodeName;

  // Backwards-compatible: if the existing Capture Settings sequence name is a
  // plain variable name, expose captured selections under it too.
  return (
    normalizeVariableName(config.captureSequenceName) ??
    normalizeVariableName(activeSequenceName)
  );
}

/** Existing Data Capture save trigger (button title "Save" or "حفظ"). */
export function isCaptureSaveAction(buttonTitle: string | undefined | null): boolean {
  const normalized = (buttonTitle || "").trim().toLowerCase();
  if (!normalized) return false;
  return ["save", "حفظ"].some((keyword) => normalized === keyword.toLowerCase());
}

/**
 * Apply a clicked button/list selection to the workflow context.
 *
 * - Keeps the existing `capturedClicks` recording while a capture sequence is
 *   active (`captureActive === true`).
 * - If a capture variable name is configured for the source node/option, sets
 *   that exact key in the context so later `{{name}}` templates resolve it.
 *
 * Returns a new context object; the input context is not mutated.
 */
export function applyCapturedSelection(
  context: Record<string, any> | null | undefined,
  input: CapturedSelectionInput
): Record<string, any> {
  const ctx: Record<string, any> = { ...(context || {}) };
  const title =
    typeof input.buttonTitle === "string" ? input.buttonTitle.trim() : "";
  const buttonId = input.buttonId || "";
  const nodeId =
    input.nodeId ||
    (typeof input.node?.id === "string" ? input.node.id : "");

  if (!title) return ctx;

  const activeSequenceName =
    ctx.captureActive === true ? ctx.captureSequenceName : null;
  const variableName =
    input.mapVariable === false
      ? null
      : resolveCaptureVariableName(input.node, buttonId, activeSequenceName);

  if (variableName) {
    ctx[variableName] = title;
  }

  if (ctx.captureActive === true) {
    const existing = Array.isArray(ctx.capturedClicks)
      ? ctx.capturedClicks
      : [];
    const click: CaptureClick = {
      buttonId,
      buttonTitle: title,
      timestamp: input.timestamp || new Date().toISOString(),
      nodeId,
    };
    if (variableName) click.variableName = variableName;
    ctx.capturedClicks = [...existing, click];
  }

  return ctx;
}

function nonEmptyTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Apply a clicked button/list selection to the workflow context using the
 * graph + route to find the source node, option title and capture name.
 *
 * Returns the next context plus metadata the callers use to decide whether the
 * update needs persisting.
 */
export function applyButtonCapture(
  context: Record<string, any> | null | undefined,
  definition: any,
  route: CaptureRouteLike | null | undefined,
  buttonId: string,
  options?: { title?: string | null; saveAction?: boolean; timestamp?: string }
): {
  context: Record<string, any>;
  variableName: string | null;
  recordedClick: boolean;
  title: string;
  saveAction: boolean;
} {
  const base = (context || {}) as Record<string, any>;
  const source = resolveCaptureSource(definition, route);
  const option = findCaptureOption(source.node, buttonId);
  const title =
    nonEmptyTitle(options?.title) ??
    nonEmptyTitle(option?.title) ??
    nonEmptyTitle(route?.title) ??
    nonEmptyTitle(buttonId) ??
    "";
  const saveAction =
    options?.saveAction === true || isCaptureSaveAction(title);
  const activeSequenceName =
    base.captureActive === true ? base.captureSequenceName : null;
  const variableName = saveAction
    ? null
    : resolveCaptureVariableName(source.node, buttonId, activeSequenceName);

  const nextContext = applyCapturedSelection(base, {
    node: saveAction ? undefined : source.node,
    nodeId: source.nodeId,
    buttonId,
    buttonTitle: title,
    mapVariable: !saveAction,
    timestamp: options?.timestamp,
  });

  const recordedClick = base.captureActive === true && !!title;

  return {
    context: nextContext,
    variableName,
    recordedClick,
    title,
    saveAction,
  };
}

/**
 * Fallback values for message templates, consulted only when the workflow
 * context does not define the variable itself.
 *
 * Sources:
 *   - `capturedClicks` entries that recorded their capture variable name
 *   - booking state fields (service/department, provider/staff, date/time,
 *     customer name) for legacy booking flows
 */
export function buildCaptureFallbackContext(
  context: Record<string, any> | null | undefined
): Record<string, any> {
  const ctx = (context || {}) as Record<string, any>;
  const fallback: Record<string, any> = {};

  const clicks = Array.isArray(ctx.capturedClicks) ? ctx.capturedClicks : [];
  for (const click of clicks) {
    if (!click || typeof click !== "object") continue;
    const name = nonEmptyTitle(click.variableName);
    const title = nonEmptyTitle(click.buttonTitle);
    if (name && title && isValidCaptureVariableName(name)) {
      fallback[name] = title;
    }
  }

  const booking =
    (ctx.bookingState && typeof ctx.bookingState === "object"
      ? ctx.bookingState
      : null) ||
    (ctx.checkBookingsState && typeof ctx.checkBookingsState === "object"
      ? ctx.checkBookingsState
      : null);
  if (booking) {
    const setIfMissing = (key: string, value: unknown) => {
      if (fallback[key] === undefined && value !== undefined && value !== null && value !== "") {
        fallback[key] = value;
      }
    };
    setIfMissing("service", booking.department || booking.serviceName || booking.departmentName);
    setIfMissing("provider", booking.staff || booking.providerName || booking.staffName);
    setIfMissing("day", booking.slotDate || booking.selectedSlotDate);
    setIfMissing("date", booking.slotDate || booking.selectedSlotDate);
    setIfMissing("time", booking.startTime || booking.selectedStartTime);
    setIfMissing("patient_name", booking.customerName);
    setIfMissing("name", booking.customerName);
    setIfMissing("visit_type", booking.visitType || booking.visit_type);
  }

  return fallback;
}

/**
 * Render a message template against the workflow context first, then fall back
 * to captured-click / booking-state sources when a variable is absent.
 */
export function resolveCaptureTemplate(
  template: string,
  context: Record<string, any> | null | undefined
): string {
  const ctx = (context || {}) as Record<string, any>;
  const fallback = buildCaptureFallbackContext(ctx);
  return resolveTemplate(
    template,
    ctx,
    Object.keys(fallback).length > 0 ? [fallback] : []
  );
}
