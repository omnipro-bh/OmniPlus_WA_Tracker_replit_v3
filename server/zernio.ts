import crypto from "crypto";
import { storage } from "./storage";

/**
 * Low-level Zernio API client. Mirrors `server/whapi.ts`: credentials resolve
 * from the `settings` table first, then `.env`, so changes take effect without
 * a restart. Endpoints verified against https://zernio.com/openapi.json
 * (v1.870.0) — see ZERNIO_API_VERIFIED.md.
 */

export interface ZernioConfig {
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

export async function getZernioConfig(): Promise<ZernioConfig> {
  const apiKey = await settingOrEnv("zernio_api_key", "ZERNIO_API_KEY");
  const webhookSecret = await settingOrEnv("zernio_webhook_secret", "ZERNIO_WEBHOOK_SECRET");
  const baseUrl =
    (await settingOrEnv("zernio_base_url", "ZERNIO_BASE_URL")) || "https://zernio.com/api/v1";
  return { apiKey, baseUrl, webhookSecret };
}

/** Mask a secret for the admin settings page (never return the raw value). */
export function maskSecret(value: string | null | undefined, prefix = ""): string {
  if (!value) return "";
  if (value.length <= 8) return "****";
  const head = prefix && value.startsWith(prefix) ? prefix : "";
  return `${head}****...${value.slice(-4)}`;
}

async function request(
  path: string,
  { method = "GET", body, apiKey, baseUrl }: { method?: string; body?: unknown; apiKey: string; baseUrl: string }
): Promise<any> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";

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
      data?.error ||
      (typeof data === "string" ? data : undefined) ||
      data?.message ||
      `Connection service request failed (status ${response.status})`;
    const err: any = new Error(typeof message === "string" ? message : JSON.stringify(message));
    err.status = response.status;
    err.code = data?.code;
    err.data = data;
    throw err;
  }

  return data;
}

/** Minimal client handle passed to the endpoint helpers. */
export type ZernioClient = Pick<ZernioConfig, "apiKey" | "baseUrl">;

// ---- Connection test ------------------------------------------------------

export async function testConnection(
  cfg: ZernioClient
): Promise<{ ok: boolean; error?: string }> {
  if (!cfg.apiKey) return { ok: false, error: "API key is not configured" };
  try {
    await request("/v1/me", { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl });
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || "Connection failed" };
  }
}

// ---- Profiles -------------------------------------------------------------

export async function createProfile(cfg: ZernioClient, name: string, externalId: string) {
  return request("/v1/profiles", {
    method: "POST",
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
    body: { name, externalId },
  });
}

export async function getProfileByExternalId(cfg: ZernioClient, externalId: string) {
  return request(`/v1/profiles?externalId=${encodeURIComponent(externalId)}`, {
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
  });
}

// ---- Connect --------------------------------------------------------------

export async function getConnectUrl(cfg: ZernioClient, profileId: string, redirectUrl: string) {
  const q = new URLSearchParams({
    profileId,
    redirect_url: redirectUrl,
    signup: "hosted",
    onboarding: "business_app",
  });
  return request(`/v1/connect/whatsapp?${q.toString()}`, {
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
  });
}

// ---- Accounts -------------------------------------------------------------

export async function getAccount(cfg: ZernioClient, accountId: string) {
  return request(`/v1/accounts/${accountId}`, { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl });
}

// ---- Sending --------------------------------------------------------------

export interface CreateConversationInput {
  accountId: string;
  participantId: string;
  message?: string;
  templateName?: string;
  templateLanguage?: string;
  templateParams?: string[];
  templateButtonParams?: Array<{ index: number; subType: string; value: string }>;
  templateCards?: Array<{ cardIndex: number; params?: string[] }>;
  category?: "utility";
  linkPreview?: boolean;
}

export function createConversation(cfg: ZernioClient, input: CreateConversationInput) {
  return request("/v1/inbox/conversations", {
    method: "POST",
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
    body: input,
  });
}

export interface SendMessageInput {
  accountId: string;
  message?: string;
  attachmentUrl?: string;
  attachmentType?: "image" | "video" | "audio" | "file";
  attachmentName?: string;
  buttons?: Array<{ type: string; title: string; payload: string }>;
  interactive?: any;
  template?: any;
  location?: { latitude: number; longitude: number; name?: string; address?: string };
  contacts?: any[];
  replyTo?: string;
  category?: "utility";
  linkPreview?: boolean;
}

export function sendConversationMessage(
  cfg: ZernioClient,
  conversationId: string,
  input: SendMessageInput
) {
  return request(`/v1/inbox/conversations/${conversationId}/messages`, {
    method: "POST",
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
    body: input,
  });
}

export async function listConversations(cfg: ZernioClient, accountId: string): Promise<any[]> {
  const data = await request(
    `/v1/inbox/conversations?accountId=${encodeURIComponent(accountId)}&platform=whatsapp`,
    { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl }
  );
  return data?.data ?? [];
}

// ---- Webhooks -------------------------------------------------------------

export async function registerWebhook(cfg: ZernioClient, url: string, events: string[]) {
  return request("/v1/webhooks/settings", {
    method: "POST",
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
    body: { name: "OmniPlus", url, events },
  });
}

/**
 * Verify the Zernio webhook signature: HMAC-SHA256 of the raw request body,
 * hex-encoded, compared timing-safe against the configured secret. Returns
 * false when no secret is configured.
 */
export function verifyZernioSignature(
  rawBody: Buffer | string,
  signature: string | undefined,
  secret: string
): boolean {
  if (!signature || !secret) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
