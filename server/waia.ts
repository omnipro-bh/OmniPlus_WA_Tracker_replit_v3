import crypto from "crypto";
import { storage } from "./storage";

/**
 * Low-level WAIA Connect API client. Credentials resolve from the `settings`
 * table first, then `.env`, so changes take effect without a restart.
 *
 * Verified against https://waiaconnect.com/en/docs (2026-11-29):
 *  - Base URL: https://api.waiaconnect.com/v1
 *  - Auth: Authorization: Bearer wc_live_…
 *  - Webhook signature: X-Connect-Signature-256 =
 *      "sha256=" + HMAC_SHA256(secret, X-Connect-Timestamp + "." + rawBody)
 *    with a 5-minute anti-replay window.
 */

export interface WaiaConfig {
  apiKey: string;
  baseUrl: string;
  webhookSecret: string;
}

async function settingOrEnv(key: string, envVar: string, fallback = ""): Promise<string> {
  try {
    const value = (await storage.getSetting(key))?.value;
    if (value) return value;
  } catch {
    // settings table unavailable — fall through to env
  }
  return process.env[envVar] || fallback;
}

export async function getWaiaConfig(): Promise<WaiaConfig> {
  const apiKey = await settingOrEnv("waia_api_key", "WAIA_API_KEY");
  const webhookSecret = await settingOrEnv("waia_webhook_secret", "WAIA_WEBHOOK_SECRET");
  const baseUrl =
    (await settingOrEnv("waia_base_url", "WAIA_BASE_URL")) || "https://api.waiaconnect.com/v1";
  return { apiKey, baseUrl, webhookSecret };
}

/** Mask a secret for the admin settings page (never return the raw value). */
export function maskSecret(value: string | null | undefined, prefix = ""): string {
  if (!value) return "";
  if (value.length <= 8) return "****";
  const head = prefix && value.startsWith(prefix) ? prefix : "";
  return `${head}****...${value.slice(-4)}`;
}

/**
 * Map a WAIA API error to a user-friendly message. Connection-not-ready 4xx
 * errors (token unavailable / number not yet connected) get an actionable
 * hint; everything else passes through the provider's message unchanged.
 */
export function friendlyError(err: any): string {
  const code = err?.code;
  const status = err?.status;
  const msg = typeof err?.message === "string" ? err.message : "";
  const lower = msg.toLowerCase();

  if (
    code === "CONNECTION_NOT_READY" ||
    code === "CONNECTION_TOKEN_REVOKED" ||
    lower.includes("access token") ||
    lower.includes("not connected") ||
    lower.includes("connection not ready") ||
    lower.includes("no usable access token")
  ) {
    return "The connection is not fully ready, please refresh the connection status on the Channels page or reconnect.";
  }

  return msg || "The connection service rejected the request.";
}

/**
 * Extract the individual field errors WAIA returns on template pre-check /
 * validation failures (`details.errors[]`, each `{ field, code, message }`, or
 * the older `details.issues[]`). Returns human-readable strings.
 */
export function extractFieldErrors(err: any): string[] {
  const details =
    err?.data?.error?.details ?? err?.data?.details ?? err?.details ?? null;
  const list = details?.errors ?? details?.issues ?? [];
  if (!Array.isArray(list)) return [];
  return list
    .map((e: any) => {
      if (typeof e === "string") return e;
      const msg = e?.message || e?.error;
      if (msg) return msg;
      if (e?.field) return `${e.field}${e?.code ? ` (${e.code})` : ""}`;
      return "";
    })
    .filter((s: string) => s && s.trim());
}

/**
 * Return a human rejection reason only when WAIA actually rejected the
 * template. WAIA includes a `rejection` object (code "NONE") even for
 * PENDING / APPROVED templates — that must NOT be surfaced as a rejection.
 */
export function templateRejectionReason(t: any): string | null {
  const code = t?.rejection?.code;
  const rejected =
    t?.status === "REJECTED" ||
    (typeof code === "string" && code !== "" && code !== "NONE");
  if (!rejected) return null;
  return t?.rejection?.text ?? t?.rejection?.raw ?? null;
}

async function request(
  path: string,
  {
    method = "GET",
    body,
    apiKey,
    baseUrl,
    idempotencyKey,
  }: {
    method?: string;
    body?: unknown;
    apiKey: string;
    baseUrl: string;
    idempotencyKey?: string;
  }
): Promise<any> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await response.text().catch(() => "");
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { rawError: text };
  }

  if (!response.ok) {
    const message =
      data?.error?.message ||
      data?.error ||
      data?.message ||
      (typeof data?.error === "string" ? data.error : undefined) ||
      `Connection service request failed (status ${response.status})`;
    const err: any = new Error(typeof message === "string" ? message : JSON.stringify(message));
    err.status = response.status;
    err.code = data?.code || data?.error?.code;
    err.data = data;
    throw err;
  }

  return data;
}

/** Minimal client handle passed to the endpoint helpers. */
export type WaiaClient = Pick<WaiaConfig, "apiKey" | "baseUrl">;

// ---- Connection test ------------------------------------------------------

export async function testConnection(cfg: WaiaClient): Promise<{ ok: boolean; error?: string }> {
  if (!cfg.apiKey) return { ok: false, error: "API key is not configured" };
  try {
    await request("/connections", { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl });
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || "Connection failed" };
  }
}

// ---- Connections ----------------------------------------------------------

export async function listConnections(cfg: WaiaClient): Promise<any[]> {
  const data = await request("/connections", { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl });
  return data?.connections ?? [];
}

export async function getConnection(cfg: WaiaClient, idOrExternalId: string) {
  return request(`/connections/${encodeURIComponent(idOrExternalId)}`, {
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
  });
}

/** Disconnect a number (`DELETE /v1/connections/{id}`), same as the panel action. */
export async function disconnectConnection(cfg: WaiaClient, idOrExternalId: string) {
  return request(`/connections/${encodeURIComponent(idOrExternalId)}`, {
    method: "DELETE",
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
  });
}

// ---- Hosted onboarding ----------------------------------------------------

export type PreviousProvider = "360dialog" | "twilio" | "gupshup" | "wati" | "other" | "none" | "unknown";

export interface OnboardingLinkInput {
  externalId: string;
  label?: string;
  intro?: "full" | "minimal";
  historyDelivery?: boolean;
  /** Answer to «was this number on another WhatsApp API provider?» — omit and the hosted page asks. */
  previousProvider?: PreviousProvider;
  /** Signup-failure help screen: `brand` (our logo), `neutral` (no brand) or `off`. */
  signupHelp?: "off" | "brand" | "neutral";
  returnOrigin?: string;
  expiresIn?: number;
  lang?: string;
  webhook?: { url: string; events?: string[] };
}

export async function createOnboardingLink(cfg: WaiaClient, input: OnboardingLinkInput) {
  // Log the exact raw request so the per-link fields can be verified in the
  // server logs (intro / historyDelivery / previousProvider / signupHelp).
  console.log("[WAIA] POST /v1/onboarding-links payload:", JSON.stringify(input));
  return request("/onboarding-links", {
    method: "POST",
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
    body: input,
  });
}

// ---- Sending --------------------------------------------------------------

export interface WaiaSendInput {
  connectionId: string;
  to: string;
  type: "text" | "image" | "video" | "audio" | "document" | "interactive" | "template";
  text?: { body: string; preview_url?: boolean };
  image?: { link: string; caption?: string };
  video?: { link: string; caption?: string };
  audio?: { link: string; voice?: boolean };
  document?: { link: string; caption?: string; filename?: string };
  interactive?: any;
  template?: { name: string; language: string; components?: any[] };
}

export function sendMessage(cfg: WaiaClient, input: WaiaSendInput) {
  return request("/messages", {
    method: "POST",
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
    body: input,
    idempotencyKey: crypto.randomUUID(),
  });
}

// ---- Templates ------------------------------------------------------------

export interface WaiaTemplateButton {
  type: "QUICK_REPLY" | "URL" | "PHONE_NUMBER" | "COPY_CODE";
  text?: string;
  url?: string;
  example?: string;
  phoneNumber?: string;
}

export interface WaiaTemplateInput {
  connectionId: string;
  name: string;
  language: string;
  category: "UTILITY" | "MARKETING";
  header?: { format: "TEXT"; text: string; example?: string } | null;
  body: { text: string; examples?: string[] };
  footer?: { text: string } | null;
  buttons?: WaiaTemplateButton[];
}

/** Submit a template to Meta (pre-checked first). Returns { template, warnings }. */
export function createTemplate(cfg: WaiaClient, input: WaiaTemplateInput) {
  return request("/templates", {
    method: "POST",
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
    body: input,
  });
}

/** List templates for a connection (per-WABA). */
export function listTemplates(cfg: WaiaClient, connectionId?: string) {
  const qs = connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : "";
  return request(`/templates${qs}`, {
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
  });
}

/** Get one template by its WAIA id (tpl_…). */
export function getTemplate(cfg: WaiaClient, waiaTemplateId: string) {
  return request(`/templates/${encodeURIComponent(waiaTemplateId)}`, {
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
  });
}

// ---- Webhooks -------------------------------------------------------------

export const WAIA_WEBHOOK_EVENTS = [
  "connection.created",
  "connection.status_changed",
  "connection.disconnected",
  "message.received",
  "message.echo",
  "message.status",
  "history.synced",
  "history.batch",
  "history.completed",
  "history.dropped",
] as const;

export async function createWebhook(
  cfg: WaiaClient,
  input: { url: string; events?: string[] }
) {
  return request("/webhooks", {
    method: "POST",
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
    body: { url: input.url, events: input.events ?? [...WAIA_WEBHOOK_EVENTS] },
  });
}

/**
 * Verify a WAIA Connect webhook delivery.
 *
 * `X-Connect-Signature-256: sha256=HMAC_SHA256(secret, "<timestamp>.<rawBody>")`
 * The timestamp is part of the HMAC, so a captured payload cannot be replayed;
 * deliveries older than 5 minutes are rejected.
 */
export function verifyWaiaSignature(
  rawBody: Buffer | string | undefined,
  timestamp: string | undefined,
  signature: string | undefined,
  secret: string,
  toleranceSeconds = 300
): boolean {
  if (!rawBody || !timestamp || !signature || !secret) return false;

  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > toleranceSeconds) return false;

  const expected =
    "sha256=" +
    crypto
      .createHmac("sha256", secret)
      .update(`${timestamp}.`)
      .update(rawBody)
      .digest("hex");

  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Normalize the WAIA envelope into the fields the route needs. */
export function normalizeWebhook(payload: any) {
  return {
    eventId: payload?.id ?? null,
    type: payload?.type ?? null,
    createdAt: payload?.createdAt ?? null,
    connection: payload?.connection ?? null,
    connectionId: payload?.connection?.id ?? null,
    externalId: payload?.connection?.externalId ?? null,
    data: payload?.data ?? null,
    test: payload?.type === "webhook.test",
  };
}

// ---- message.status mapping ----------------------------------------------

/**
 * Ordering for our message statuses, so a late/out-of-order webhook cannot
 * move a message backwards (e.g. a "sent" arriving after "read").
 */
export const MESSAGE_STATUS_RANK: Record<string, number> = {
  QUEUED: 0,
  PENDING: 0,
  SENT: 1,
  DELIVERED: 2,
  FAILED: 3,
  READ: 4,
  REPLIED: 4,
};

/** Map a WAIA `message.status` value to our message status enum. */
export function messageStatusFromWaia(status: string): "SENT" | "DELIVERED" | "READ" | "FAILED" | null {
  switch (String(status || "").toLowerCase()) {
    case "sent":
    case "accepted":
      return "SENT";
    case "delivered":
      return "DELIVERED";
    case "read":
      return "READ";
    // `held` is terminal in WAIA (a marketing hold) — it will never be sent.
    case "failed":
    case "held":
      return "FAILED";
    default:
      return null;
  }
}

/**
 * Build a readable failure reason from a WAIA `message.status` payload. WAIA
 * puts the useful text in `explanation`, `errors[]`, `lastError`, `failureCode`
 * and (for the previous-provider case) `diagnosis`.
 */
export function messageFailureReason(data: any): string {
  const code = data?.failureCode || data?.lastErrorCode || null;
  const explanation = data?.explanation || null;
  const metaError = Array.isArray(data?.errors) ? data.errors[0] : null;
  const title =
    explanation?.title ||
    metaError?.title ||
    metaError?.message ||
    data?.diagnosis?.title ||
    data?.lastError ||
    null;
  const detail = explanation?.detail || metaError?.message || data?.diagnosis?.cause || null;
  const action = explanation?.action || null;

  const parts: string[] = [];
  if (title) parts.push(String(title));
  if (detail && detail !== title) parts.push(String(detail));
  if (code && !parts.some((p) => p.includes(String(code)))) parts.push(`(${code})`);
  if (action) parts.push(`Action: ${action}`);
  if (data?.heldUntil) parts.push(`Held until ${data.heldUntil}`);

  return parts.join(" — ") || "The message was rejected by the provider.";
}
