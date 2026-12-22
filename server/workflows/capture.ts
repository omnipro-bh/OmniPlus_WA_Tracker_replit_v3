/**
 * Display Label → workflow variable bridge.
 *
 * On every button/list option click (live webhook, Test Panel sandbox and
 * web-chat) the clicked option text is stored in the workflow context under a
 * variable derived from the source node's Display Label (`node.data.label`):
 *
 *   - spaces become `_`
 *   - non-alphanumeric characters (except `_`) become `_`
 *   - leading/trailing `_` are trimmed
 *   - case is preserved (`Dental Services` → `Dental_Services`)
 *
 * This is independent of Capture Settings: it runs whether or not a Data
 * Capture sequence is active. Existing Data Capture recording (`capturedClicks`)
 * is kept unchanged.
 *
 * `input.text` replies are mirrored under the input node's Display Label too
 * (in addition to the node's configured `variableName`), so templates can use
 * the same `{{Display_Label}}` syntax for typed values such as Patient Name.
 *
 * Later message nodes render `{{variable}}` from the workflow context first,
 * then fall back to captured-click / booking-state sources as before.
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

/** Keys that must never be written through a Display Label. */
const UNSAFE_VARIABLE_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
  ...RESERVED_CONTEXT_KEYS,
]);

function isValidCaptureVariableName(name: string): boolean {
  return VARIABLE_NAME_RE.test(name) && !UNSAFE_VARIABLE_NAMES.has(name);
}

/**
 * Convert a node Display Label into a workflow variable name.
 * Returns an empty string when the label contains no usable characters.
 */
export function slugifyDisplayLabel(label: unknown): string {
  if (typeof label !== "string") return "";
  return label
    .replace(/\s/g, "_")
    .replace(/[^A-Za-z0-9_]/g, "_")
    .replace(/^_+|_+$/g, "");
}

export interface CaptureClick {
  buttonId: string;
  buttonTitle: string;
  timestamp: string;
  nodeId: string;
  /** Display Label variable the selection was mirrored into, when valid. */
  variableName?: string;
}

export interface CapturedSelectionInput {
  /** Source node that declared the clicked button/list row. */
  node?: any;
  nodeId?: string | null;
  buttonId?: string;
  buttonTitle?: string;
  /** Skip mirroring the title into a context variable. */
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

function captureNodeId(node: any): string {
  return typeof node?.id === "string" && node.id ? node.id : "(unknown)";
}

/**
 * Resolve the workflow variable name for a source node from its Display Label.
 *
 * Empty, unusable, invalid or reserved labels never fall back to the node id:
 * the skip is logged and no variable is written.
 */
export function resolveCaptureVariableName(node: any): string | null {
  const nodeId = captureNodeId(node);
  const label = node?.data?.label;

  if (typeof label !== "string" || !label.trim()) {
    console.warn(
      `[Capture] Skipping variable capture: node "${nodeId}" has an empty Display Label`
    );
    return null;
  }

  const trimmedLabel = label.trim();
  const name = slugifyDisplayLabel(label);
  if (!name) {
    console.warn(
      `[Capture] Skipping variable capture: node "${nodeId}" Display Label "${trimmedLabel}" has no usable characters`
    );
    return null;
  }

  if (!isValidCaptureVariableName(name)) {
    console.warn(
      `[Capture] Skipping variable capture: node "${nodeId}" Display Label "${trimmedLabel}" resolves to invalid or reserved variable "${name}"`
    );
    return null;
  }

  return name;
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
 * - Stores the clicked option text under the source node's Display Label
 *   variable (independent of Capture Settings).
 *
 * Returns a new context object; the input context is not mutated.
 */
export function applyCapturedSelection(
  context: Record<string, any> | null | undefined,
  input: CapturedSelectionInput,
  precomputedVariableName?: string | null
): Record<string, any> {
  const ctx: Record<string, any> = { ...(context || {}) };
  const title =
    typeof input.buttonTitle === "string" ? input.buttonTitle.trim() : "";
  const buttonId = input.buttonId || "";
  const nodeId =
    input.nodeId ||
    (typeof input.node?.id === "string" ? input.node.id : "");

  if (!title) return ctx;

  let variableName: string | null = null;
  if (input.mapVariable !== false) {
    variableName =
      precomputedVariableName !== undefined
        ? precomputedVariableName
        : resolveCaptureVariableName(input.node);
  }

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
 * graph + route to find the source node and option title.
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
  const variableName = title ? resolveCaptureVariableName(source.node) : null;

  const nextContext = applyCapturedSelection(
    base,
    {
      node: source.node,
      nodeId: source.nodeId,
      buttonId,
      buttonTitle: title,
      timestamp: options?.timestamp,
    },
    variableName
  );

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
