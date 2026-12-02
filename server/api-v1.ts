import type { Express, NextFunction, Request, Response } from "express";
import crypto from "crypto";
import { storage } from "./storage";
import * as messaging from "./messaging";
import { requireAuth, requireOwner, type AuthRequest } from "./auth";
import { isSubscriptionExempt } from "./demo-account";
import { friendlyError } from "./waia";
import {
  buildWaiaTemplatePayload,
  renderTemplateBody,
} from "@shared/waia-mapping";
import type { Channel } from "@shared/schema";

const API_KEY_PREFIX = "omni_live_";
const API_KEY_BYTES = 24;

function hashApiKey(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function generateRawApiKey(): string {
  return `${API_KEY_PREFIX}${crypto.randomBytes(API_KEY_BYTES).toString("base64url")}`;
}

/** True when the user's current plan includes white-label API access. */
export async function userHasApiAccess(userId: number): Promise<boolean> {
  const subscription = await storage.getActiveSubscriptionForUser(userId);
  if (!subscription) return false;
  const plan = await storage.getPlan(subscription.planId);
  return !!plan?.apiAccess;
}

type ApiUser = { id: number; email: string; status: string };

interface ApiKeyRequest extends Request {
  apiUser?: ApiUser;
  apiKeyId?: number;
}

/**
 * Authenticate `Authorization: Bearer omni_live_...`. The raw key is hashed and
 * looked up; access is re-checked against the user's current plan so revoking
 * the plan feature immediately stops existing keys.
 */
async function authenticateApiKey(req: ApiKeyRequest, res: Response, next: NextFunction) {
  try {
    const header = String(req.headers.authorization || "");
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) {
      return res.status(401).json({
        success: false,
        error: "Missing API key. Send it as: Authorization: Bearer <key>",
      });
    }

    const raw = match[1].trim();
    const apiKey = await storage.getApiKeyByHash(hashApiKey(raw));
    if (!apiKey) {
      return res.status(401).json({ success: false, error: "Invalid API key." });
    }

    const user = await storage.getUser(apiKey.userId);
    if (!user || user.status !== "active") {
      return res.status(403).json({ success: false, error: "This API key's account is not active." });
    }

    if (!(await userHasApiAccess(user.id))) {
      return res.status(403).json({
        success: false,
        error: "API access is not enabled on this account's plan.",
      });
    }

    // Fire-and-forget usage timestamp; never block the send on it.
    void storage.touchApiKey(apiKey.id).catch(() => undefined);

    req.apiUser = { id: user.id, email: user.email, status: user.status };
    req.apiKeyId = apiKey.id;
    return next();
  } catch (error: any) {
    console.error("[API v1] Authentication error:", error);
    return res.status(500).json({ success: false, error: "Could not authenticate the API key." });
  }
}

function extractProviderMessageId(result: any): string | null {
  return result?.id || result?.message?.id || result?.messages?.[0]?.id || null;
}

function apiError(res: Response, status: number, error: string, extra: Record<string, unknown> = {}) {
  return res.status(status).json({ success: false, error, ...extra });
}

export function registerApiV1Routes(app: Express) {
  // ---------------------------------------------------------------------------
  // API key management (session-authenticated, used by Settings → API Access)
  // ---------------------------------------------------------------------------

  app.get("/api/api-keys", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = req.impersonatedUser?.id || req.userId!;
      const apiAccess = await userHasApiAccess(effectiveUserId);
      const keys = apiAccess ? await storage.getApiKeysForUser(effectiveUserId) : [];

      res.json({
        apiAccess,
        keys: keys.map((key) => ({
          id: key.id,
          name: key.name,
          masked: `${key.keyPrefix}...${key.lastFour}`,
          lastFour: key.lastFour,
          createdAt: key.createdAt,
          lastUsedAt: key.lastUsedAt,
        })),
      });
    } catch (error: any) {
      console.error("List API keys error:", error);
      res.status(500).json({ error: "Failed to load API keys" });
    }
  });

  app.post("/api/api-keys", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = req.impersonatedUser?.id || req.userId!;

      if (!(await userHasApiAccess(effectiveUserId))) {
        return res.status(403).json({
          error: "API access is not included in your current plan.",
          upgradeRequired: true,
        });
      }

      const existing = await storage.getApiKeysForUser(effectiveUserId);
      if (existing.length >= 10) {
        return res.status(400).json({
          error: "You already have 10 API keys. Revoke one before creating another.",
        });
      }

      const name = String(req.body?.name ?? "").trim().slice(0, 80) || "API key";
      const rawKey = generateRawApiKey();

      const created = await storage.createApiKey({
        userId: effectiveUserId,
        key: hashApiKey(rawKey),
        keyPrefix: rawKey.slice(0, API_KEY_PREFIX.length + 4),
        lastFour: rawKey.slice(-4),
        name,
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "CREATE_API_KEY",
        meta: {
          entity: "api_key",
          entityId: created.id,
          targetUserId: effectiveUserId,
          name,
        },
      });

      // The raw key is shown exactly once; only its hash is stored.
      res.status(201).json({
        id: created.id,
        name: created.name,
        key: rawKey,
        masked: `${created.keyPrefix}...${created.lastFour}`,
        createdAt: created.createdAt,
      });
    } catch (error: any) {
      console.error("Create API key error:", error);
      res.status(500).json({ error: "Failed to create API key" });
    }
  });

  app.delete("/api/api-keys/:id", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = req.impersonatedUser?.id || req.userId!;
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) {
        return res.status(400).json({ error: "Invalid API key id" });
      }

      const deleted = await storage.deleteApiKey(id, effectiveUserId);
      if (!deleted) {
        return res.status(404).json({ error: "API key not found" });
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "REVOKE_API_KEY",
        meta: { entity: "api_key", entityId: id, targetUserId: effectiveUserId },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Revoke API key error:", error);
      res.status(500).json({ error: "Failed to revoke API key" });
    }
  });

  // ---------------------------------------------------------------------------
  // White-label send API
  // ---------------------------------------------------------------------------

  // Lets an external system discover the channel ids it may send from.
  app.get("/api/v1/channels", authenticateApiKey, async (req: ApiKeyRequest, res: Response) => {
    try {
      const user = req.apiUser!;
      const channels = await storage.getChannelsForUser(user.id);
      res.json({
        success: true,
        channels: channels.map((channel) => ({
          id: channel.id,
          name: channel.label,
          type: channel.provider === "waia" ? "coexistence" : "qr",
          status: channel.status,
          authorized: channel.authStatus === "AUTHORIZED",
          expiresAt: channel.expiresAt,
        })),
      });
    } catch (error: any) {
      console.error("[API v1] List channels error:", error);
      return apiError(res, 500, "Could not load channels.");
    }
  });

  app.post(
    "/api/v1/messages/send",
    authenticateApiKey,
    async (req: ApiKeyRequest, res: Response) => {
      const user = req.apiUser!;
      const { channelId, to, type } = req.body ?? {};

      const parsedChannelId = parseInt(String(channelId), 10);
      if (!Number.isFinite(parsedChannelId)) {
        return apiError(res, 400, "channelId is required and must be a number.");
      }

      const recipient = String(to ?? "").trim();
      if (!recipient) {
        return apiError(res, 400, "to is required (phone number with country code).");
      }

      if (type !== "template" && type !== "text") {
        return apiError(res, 400, 'type must be either "template" or "text".');
      }

      let channel: Channel | undefined;
      try {
        channel = await storage.getChannel(parsedChannelId);
      } catch (error: any) {
        console.error("[API v1] Channel lookup failed:", error);
        return apiError(res, 500, "Could not load the channel.");
      }

      if (!channel || channel.userId !== user.id) {
        return apiError(res, 404, "Channel not found.");
      }
      if (channel.status !== "ACTIVE" || channel.authStatus !== "AUTHORIZED") {
        return apiError(res, 400, "Channel must be active and authorized.");
      }
      if (
        channel.expiresAt &&
        new Date(channel.expiresAt) <= new Date() &&
        !isSubscriptionExempt(user.email)
      ) {
        return apiError(res, 400, "Channel has expired. Extend it before sending.");
      }

      // Validate the message-specific fields before creating any records.
      const parameters = Array.isArray(req.body?.parameters)
        ? req.body.parameters.map((value: unknown) => String(value))
        : [];
      const templateName = String(req.body?.templateName ?? "").trim();
      const language = String(req.body?.language ?? "").trim() || "en";
      const textBody = String(req.body?.body ?? "").trim();

      if (type === "template") {
        if (!templateName) {
          return apiError(res, 400, "templateName is required for template messages.");
        }
        if (channel.provider !== "waia") {
          return apiError(
            res,
            400,
            "Template messages are only supported on Coexistence channels. Use type \"text\" for QR channels."
          );
        }
      } else if (!textBody) {
        return apiError(res, 400, "body is required for text messages.");
      }

      // Daily single-message cap, same rule as the UI send path.
      const subscription = await storage.getActiveSubscriptionForUser(user.id);
      if (!subscription) {
        return apiError(res, 403, "No active subscription. Please subscribe to a plan.");
      }
      const plan = await storage.getPlan(subscription.planId);
      if (!plan) {
        return apiError(res, 500, "Plan not found.");
      }
      if (plan.dailyMessagesLimit !== -1) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const todaysJobs = await storage.getJobsForUser(user.id);
        const sentToday = todaysJobs
          .filter((job) => new Date(job.createdAt) >= today && job.type === "SINGLE")
          .reduce((sum, job) => sum + job.total, 0);
        if (sentToday >= plan.dailyMessagesLimit) {
          return apiError(res, 429, `Daily message limit reached (${plan.dailyMessagesLimit}).`, {
            code: "DAILY_LIMIT_REACHED",
          });
        }
      }

      // WAIA templates must exist locally and be approved so the body can be
      // rendered and Meta never receives an unapproved template.
      let localTemplate: Awaited<ReturnType<typeof storage.getWaiaTemplate>> | undefined;
      if (type === "template") {
        const templates = await storage.getWaiaTemplatesForUser(user.id, channel.id);
        localTemplate = templates.find(
          (template) =>
            template.name === templateName &&
            (template.language || "en") === language
        );
        if (!localTemplate) {
          return apiError(
            res,
            404,
            `Template "${templateName}" (${language}) was not found on this channel.`
          );
        }
        if (localTemplate.status !== "APPROVED") {
          return apiError(
            res,
            400,
            `Template "${templateName}" is not approved (status: ${localTemplate.status}).`
          );
        }
      }

      const job = await storage.createJob({
        userId: user.id,
        channelId: channel.id,
        type: "SINGLE",
        status: "PENDING",
        total: 1,
        queued: 0,
        pending: 1,
        sent: 0,
        delivered: 0,
        read: 0,
        failed: 0,
        replied: 0,
      });

      const payload =
        type === "template"
          ? buildWaiaTemplatePayload({
              to: recipient,
              name: templateName,
              language,
              params: parameters,
            })
          : { to: recipient.replace(/[^0-9]/g, ""), type: "text", text: { body: textBody } };

      const message = await storage.createMessage({
        jobId: job.id,
        to: recipient,
        body:
          type === "template"
            ? renderTemplateBody(localTemplate?.body, parameters)
            : textBody,
        buttons: [],
        status: "PENDING",
        messageType: type === "template" ? "template" : "text",
        mediaUrl: null,
        waiaTemplateId: type === "template" ? localTemplate?.id ?? null : null,
        waiaTemplateParams: type === "template" ? parameters : null,
        payload,
      });

      try {
        const result =
          type === "template"
            ? await messaging.sendTemplate(channel, recipient, {
                name: templateName,
                language,
                params: parameters,
              })
            : await messaging.sendMessage(channel, recipient, {
                kind: "text",
                body: textBody,
              });

        const providerMessageId = extractProviderMessageId(result);

        // A 202 + "held" is a terminal marketing/quota hold: never delivered.
        if (String(result?.status || "").toLowerCase() === "held") {
          const heldReason = `Message held by the provider${
            result?.reason ? ` (${result.reason})` : ""
          }${result?.heldUntil ? ` until ${result.heldUntil}` : ""} — it was not sent.`;
          await storage.updateMessage(message.id, {
            providerMessageId,
            status: "FAILED",
            error: heldReason,
          });
          await storage.updateJob(job.id, { status: "FAILED", pending: 0, failed: 1 });
          return apiError(res, 400, heldReason, {
            status: "FAILED",
            messageId: providerMessageId ?? String(message.id),
            held: true,
            reason: result?.reason ?? null,
          });
        }

        await storage.updateMessage(message.id, { providerMessageId, status: "SENT" });
        await storage.updateJob(job.id, { status: "COMPLETED", pending: 0, sent: 1 });

        await storage.createAuditLog({
          actorUserId: user.id,
          action: "SEND_MESSAGE",
          meta: {
            entity: "job",
            entityId: job.id,
            messageId: message.id,
            to: recipient,
            provider: channel.provider,
            source: "api_v1",
            type,
          },
        });

        return res.json({
          success: true,
          messageId: providerMessageId ?? String(message.id),
          providerMessageId,
          id: message.id,
          status: "SENT",
        });
      } catch (err: any) {
        const providerMessage = err?.message ? String(err.message) : "Failed to send message";
        const friendly = friendlyError(err);
        console.error("[API v1] Send error:", providerMessage, err?.data);

        await storage.updateMessage(message.id, {
          status: "FAILED",
          error: providerMessage,
        });
        await storage.updateJob(job.id, { status: "FAILED", pending: 0, failed: 1 });

        const httpStatus = err?.status && err.status >= 400 && err.status < 500 ? 400 : 502;
        return apiError(res, httpStatus, friendly, {
          status: "FAILED",
          messageId: String(message.id),
          code: err?.code,
          providerMessage,
        });
      }
    }
  );
}
