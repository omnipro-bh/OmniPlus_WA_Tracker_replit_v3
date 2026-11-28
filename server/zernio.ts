import crypto from "crypto";
import { storage } from "./storage";

/**
 * Low-level Zernio API client. Mirrors `server/whapi.ts`: config resolves
 * from env first, then the `settings` table, then a default.
 *
 * Endpoints verified against https://zernio.com/openapi.json (v1.870.0) — see
 * ZERNIO_API_VERIFIED.md for the exact field shapes.
 */

export interface ZernioConfig {
  apiKey: string;
  baseUrl: string;
  webhookSecret: string;
}

export async function getZernioConfig(): Promise<ZernioConfig> {
  const apiKey =
    process.env.ZERNIO_API_KEY ||
    (await storage.getSetting("zernio_api_key"))?.value ||
    "";
  const baseUrl =
    process.env.ZERNIO_BASE_URL ||
    (await storage.getSetting("zernio_base_url"))?.value ||
    "https://zernio.com/api/v1";
  const webhookSecret =
    process.env.ZERNIO_WEBHOOK_SECRET ||
    (await storage.getSetting("zernio_webhook_secret"))?.value ||
    "";
  return { apiKey, baseUrl, webhookSecret };
}

async function request(
  path: string,
  { method = "GET", body, apiKey }: { method?: string; body?: unknown; apiKey: string }
): Promise<any> {
  const baseUrl = process.env.ZERNIO_BASE_URL || "https://zernio.com/api/v1";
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
      `Zernio request failed (status ${response.status})`;
    const err: any = new Error(typeof message === "string" ? message : JSON.stringify(message));
    err.status = response.status;
    err.code = data?.code;
    err.data = data;
    throw err;
  }

  return data;
}

// ---- Profiles -------------------------------------------------------------

export async function createProfile(apiKey: string, name: string, externalId: string) {
  return request("/v1/profiles", {
    method: "POST",
    apiKey,
    body: { name, externalId },
  });
}

export async function getProfileByExternalId(apiKey: string, externalId: string) {
  return request(`/v1/profiles?externalId=${encodeURIComponent(externalId)}`, { apiKey });
}

// ---- Connect --------------------------------------------------------------

export async function getConnectUrl(apiKey: string, profileId: string, redirectUrl: string) {
  const q = new URLSearchParams({
    profileId,
    redirect_url: redirectUrl,
    signup: "hosted",
    onboarding: "business_app",
  });
  return request(`/v1/connect/whatsapp?${q.toString()}`, { apiKey });
}

// ---- Accounts -------------------------------------------------------------

export async function getAccount(apiKey: string, accountId: string) {
  return request(`/v1/accounts/${accountId}`, { apiKey });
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

export function createConversation(apiKey: string, input: CreateConversationInput) {
  return request("/v1/inbox/conversations", { method: "POST", apiKey, body: input });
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
  apiKey: string,
  conversationId: string,
  input: SendMessageInput
) {
  return request(`/v1/inbox/conversations/${conversationId}/messages`, {
    method: "POST",
    apiKey,
    body: input,
  });
}

export async function listConversations(apiKey: string, accountId: string): Promise<any[]> {
  const data = await request(`/v1/inbox/conversations?accountId=${encodeURIComponent(accountId)}&platform=whatsapp`, {
    apiKey,
  });
  return data?.data ?? [];
}

// ---- Webhooks -------------------------------------------------------------

export async function registerWebhook(
  apiKey: string,
  url: string,
  events: string[]
) {
  return request("/v1/webhooks/settings", {
    method: "POST",
    apiKey,
    body: { name: "OmniPlus", url, events },
  });
}

/**
 * Verify the Zernio webhook signature: HMAC-SHA256 of the raw request body,
 * hex-encoded, compared timing-safe against the configured secret. Returns
 * false when no secret is configured (caller decides whether that is fatal).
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
