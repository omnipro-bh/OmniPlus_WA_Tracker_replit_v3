import type { Express, Request, Response } from "express";
import { storage, type CalendarSlot, type CalendarBooking, BLOCKING_BOOKING_STATUSES, BookingSlotUnavailableError, occupiedWindowForDate, type OccupiedWindowSource } from "./storage";
import { db } from "./db";
import { eq, and, inArray, desc, asc, gte, sql } from "drizzle-orm";
import { workflows, conversationStates, workflowExecutions, firstMessageFlags, users, messages, jobs, termsDocuments, sentMessages, CUSTOM_FIELDS_DEFAULT_LIMIT, CUSTOM_FIELDS_MAX_LIMIT } from "@shared/schema";
import * as schema from "@shared/schema";
import { hashPassword, comparePassword, generateToken, sessionCookieMaxAgeMs, requireAuth, requireAdmin, requireOwner, effectiveUserId, identityUserId, signShareSession, requireShareSession, signChatSession, verifyChatSession, requireChatSession, clearChatSessionCookie, chatSessionCookieOptions, CHAT_SESSION_COOKIE, type AuthRequest, type ShareRequest, type ChatRequest } from "./auth";
import { generateToken as generateShareToken, hashToken as hashShareToken, assignSlot, serializeShareLink, timingEqualizeCompare, projectBooking, filterBookingsByConfig, buildCsvHeader, buildCsvRow, getShareBookingsForLink, enrichBookingsForUser } from "./share-links";
import { createWebChatLink, rotateWebChatLink, serializeWebChatLink } from "./chat-links";
import { registerApiV1Routes } from "./api-v1";
import { registerInboxRoutes } from "./inbox";
import { neutralSyncError } from "./inbox-sync";
import { registerQuickReplyRoutes } from "./quick-replies";
import { registerLabelRoutes } from "./labels";
import { registerChatContactRoutes } from "./chat-contacts";
import { registerAgentRoutes } from "./agents";
import { registerDepartmentRoutes } from "./departments";
import { registerBranchRoutes } from "./branches";
import { registerGroupRoutes } from "./groups";
import { registerNewsletterRoutes } from "./newsletters";
import { resolveAiStudioAccess } from "./plan-access";
import { isTenantBlocked, resolveAccountBlock, revokeAccountSessions } from "./account-guard";
import { accountBlockReason } from "./account-status";
import { notifyTenant, saveSubscription, deleteSubscription, vapidPublicKey, isPushConfigured } from "./push";
import { computePageAccess, sanitizePageAccessOverrides, allPagesAllowed } from "./page-access";
import { getClientIp, checkIpThrottled, recordIpAttempt, checkTokenLocked, recordTokenFailure, recordTokenSuccess, checkWriteThrottled, recordWrite } from "./share-rate-limit";
import { renderBookingTemplate, formatBookingDateRange } from "./booking-template";
import { compileFormula, detectCalcCycle } from "@shared/calc-formula";
import { DEFAULT_DAY_NAMES, findTimeSlotLabelDay, normalizeGroupedImport, normalizeImportMatchKey, parseDayOfWeek, resolveTimeSlotLabelDay, resolveTimeSlotLabelGroupTarget } from "@shared/booking-import";
import { z } from "zod";
import type { InsertUser, InsertChannel, InsertTemplate, InsertJob, InsertMessage, InsertWorkflow, InsertOfflinePayment, InsertPlan } from "@shared/schema";
import { 
  insertChannelSchema, 
  insertTemplateSchema, 
  insertJobSchema, 
  insertMessageSchema, 
  insertWorkflowSchema,
  insertOfflinePaymentSchema,
  insertPlanSchema,
  insertPlanRequestSchema,
  insertCouponSchema,
  buttonSchema
} from "@shared/schema";
import { createPaypalOrder, capturePaypalOrder, loadPaypalDefault, verifyPayPalOrder } from "./paypal";
import { verifyWebhookSignature } from "./paypal-webhooks";
import * as whapi from "./whapi";
import * as messaging from "./messaging";
import * as waia from "./waia";
import {
  normalizeAllowedChannelTypes,
  planAllowsProvider,
  channelTypeUpgradeMessage,
} from "@shared/channel-types";
import {
  MAPPABLE_STANDARD_COLUMNS,
  buildMappedParams,
  buildWaiaTemplatePayload,
  collectMappableColumns,
  extractCustomColumns,
  isStandardCsvColumn,
  normalizeColumnName,
  normalizeTemplateMapping,
  renderTemplateBody,
  resolveContactColumn,
  templateVariableIndexes,
  type TemplateMappingEntry,
} from "@shared/waia-mapping";
import { requireFeature, featureEnabled } from "./features";
import { isSubscriptionExempt } from "./demo-account";
import { UPLOADS_ROOT, resolveUploadPath } from "./uploads";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { executeHttpNode, getNextNodeByHandle } from "./workflows/httpNodeExecutor";
import { executeGoogleSheetsWorkflowNode } from "./workflows/googleSheetsExecutor";
import { executeAiAgentWorkflowNode } from "./workflows/aiAgentExecutor";
import { loadAiStudioConfig } from "./ai/studioConfig";
import { computeKpis } from "./ai/kpi";
import {
  aiLeadsColumnsKey,
  aiLeadsTabKey,
  aiStudioInstructionsKey,
  aiStudioObjectivesKey,
  aiStudioPersonaKey,
  AI_SHEET_TAB_SCHEMA,
} from "@shared/ai-defaults";
import {
  applyButtonCapture,
  resolveCaptureTemplate,
  resolveCaptureVariableName,
} from "./workflows/capture";
import { FLOW_STEP_LIMITS, resolveButtonRoute, runFlow, type FlowHost } from "./workflows/flowRunner";
import {
  enforceContextCeiling,
  getNextNodeBySingleEdge,
  MAX_CAPTURE_LENGTH,
  MAX_CONTEXT_BYTES,
} from "./workflows/flowControl";
import { VARIABLE_NAME_RE, validateWorkflowNodeConfigs } from "@shared/workflow-validation";
import { buildSandboxHost, resolveSandboxStartNode, captureSandboxText, assembleSandboxResponse, sandboxTickSchema } from "./workflows/sandbox";
import { checkSandboxThrottled, recordSandboxTick } from "./workflows/sandbox-rate-limit";
import { dispatchSandboxBookingTick } from "./workflows/sandbox-booking";
import { runBookingNode, runBookingStep, isBookingTextStep, type BookingEngine } from "./workflows/booking-engine";
import { pickSendChannel } from "./workflows/send-channel";
import { checkIpSessionThrottled, recordIpSession, checkMessageThrottled, recordMessage, checkPollThrottled, recordPoll, checkRestartThrottled, recordRestart } from "./chat-rate-limit";
import { bootstrapSession, handleChatMessage, getChatMessages, getRecentMessages, restartChatSession, endChatSession } from "./workflows/chat-tick";
import { applyHandover, setChatBotActive, HandoverError } from "./workflows/handover";
import {
  inboundChannelInactiveReason,
  isInboundChannelActive,
  resolveAllowedChannelIds,
} from "./channel-access";
import {
  isWaiaBillingError,
  publicProviderErrorText,
} from "@shared/waia-white-label";
import { markBotSend } from "./bot-marker";

dayjs.extend(utc);
dayjs.extend(timezone);

// ---------------------------------------------------------------------------
// Phase 4A-3b-1 — WhatsApp adapter for the shared booking engine.
//
// The engine (./workflows/booking-engine) owns the booking state machine; this
// adapter owns the WhatsApp side effects: Whapi delivery and the
// `conversation_states` writes. `canSend` mirrors the old ACTIVE/AUTHORIZED
// channel requirement, so a missing channel keeps the historical silent 200.
//
// `saveState` maps 1:1 onto the three `db.update(conversationStates)` shapes the
// inline code used:
//   - `{ context }`                  → context only
//   - `{ context, touch: true }`     → context + last_message_at
//   - `{ context, cursor }`          → context + current_node_id
// ---------------------------------------------------------------------------
function buildWhatsAppBookingEngine(args: {
  userId: number;
  workflowId: number;
  definition: { nodes?: any[]; edges: any[] };
  customerPhone: string;
  conversationStateId: number;
  activeChannel: any;
  onLog?: (entry: Record<string, any>) => void;
}): BookingEngine {
  const canSend = Boolean(
    args.activeChannel &&
      (args.activeChannel.whapiChannelToken || args.activeChannel.waiaConnectionId)
  );

  return {
    userId: args.userId,
    workflowId: args.workflowId,
    definition: args.definition,
    customerPhone: args.customerPhone,
    remindersSupported: true,
    // WhatsApp keeps `bookings.workflow_id` NULL (4A-3b decision 3). Web chat
    // sets it in ./workflows/chat-booking.ts.
    bookingWorkflowId: null,
    effects: {
      canSend,
      sendText: async (body) => {
        const response = await messaging.sendMessage(args.activeChannel, args.customerPhone, {
          kind: "text",
          body,
        });
        markBotSend(response);
      },
      sendList: async (message) => {
        const response = await messaging.sendMessage(args.activeChannel, args.customerPhone, {
          kind: "interactive",
          type: "list",
          body: { text: message.body },
          action: {
            list: {
              sections: message.sections,
              label: message.buttonLabel,
            },
          },
        });
        markBotSend(response);
      },
      saveState: async ({ context, cursor, touch }) => {
        const patch: any = { context, updatedAt: new Date() };
        if (touch) patch.lastMessageAt = new Date();
        if (cursor !== undefined) patch.currentNodeId = cursor;
        await db
          .update(conversationStates)
          .set(patch)
          .where(eq(conversationStates.id, args.conversationStateId));
      },
      log: args.onLog,
    },
  };
}

// Helper function to get the effective (tenant) user ID.
// Handles impersonation and sub-users: an agent operates on their owner's data.
function getEffectiveUserId(req: AuthRequest): number {
  return req.impersonatedUser?.id || req.user?.parentUserId || req.userId!;
}

// The signed-in identity (agent or owner), unaffected by tenant scoping.
function getIdentityUserId(req: AuthRequest): number {
  return req.impersonatedUser?.id || req.userId!;
}

// Helper: today's date in Asia/Bahrain as "YYYY-MM-DD"
function todayInBahrain(): string {
  return dayjs().tz("Asia/Bahrain").format("YYYY-MM-DD");
}

// Resolve a booking for a share link, enforcing ownership + the link's own
// visibility scope (so link A can't act on a booking only visible in link B).
async function resolveShareBookingInScope(link: schema.BookingShareLink, bookingId: number): Promise<schema.Booking | null> {
  const booking = await storage.getBooking(bookingId);
  if (!booking || booking.userId !== link.userId) return null;
  const [enriched] = await enrichBookingsForUser(link.userId, [booking]);
  if (filterBookingsByConfig([enriched], link.config, todayInBahrain()).length === 0) return null;
  return booking;
}

// Helper: day-of-week (0=Sunday..6=Saturday) for a "YYYY-MM-DD" date string.
// A pure calendar date has a timezone-independent weekday, so parse as UTC components.
function dayOfWeekFromDate(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "YYYY-MM-DD" -> "Friday, Nov 13, 2026"
function formatWeekdayDate(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  return `${WEEKDAY_NAMES[dayOfWeekFromDate(dateStr)]}, ${MONTH_NAMES[m - 1]} ${d}, ${y}`;
}

// Helper: "HH:MM" -> minutes since midnight
function timeToMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

// Helper: minutes since midnight -> "HH:MM"
function minutesToTime(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

// Helper: enumerate each "YYYY-MM-DD" date in [from, to] inclusive (UTC, DST-safe)
function eachDateInRange(from: string, to: string): string[] {
  const dates: string[] = [];
  const start = new Date(from + "T00:00:00Z");
  const end = new Date(to + "T00:00:00Z");
  for (let d = start; d <= end; d = new Date(d.getTime() + 86400000)) {
    dates.push(d.toISOString().split("T")[0]);
  }
  return dates;
}

// Pure helper: compute available time windows by subtracting occupying (confirmed/completed)
// bookings from each staff's weekly slot windows, per date in the range. No DB calls.
function computeAvailableSlots(
  slots: CalendarSlot[],
  bookings: CalendarBooking[],
  from: string,
  to: string,
  excludeBookingId?: number
): Array<{
  slotDate: string;
  startTime: string;
  endTime: string;
  staffId: number;
  staffName: string;
  departmentId: number;
  departmentName: string;
}> {
  // Group occupying bookings by staff|date -> list of [startMin, endMin] intervals.
  // Multi-day bookings are expanded across their inclusive [slotDate, endDate]
  // span (clamped to the requested [from, to] range) so they occupy every day.
  const occupyingByStaffDate = new Map<string, Array<[number, number]>>();
  for (const b of bookings) {
    if (excludeBookingId !== undefined && b.id === excludeBookingId) continue;
    if (!(BLOCKING_BOOKING_STATUSES as readonly string[]).includes(b.status)) continue;
    const spanEnd = b.endDate ?? b.slotDate;
    for (const d of eachDateInRange(b.slotDate, spanEnd)) {
      if (d < from || d > to) continue;
      const [ws, we] = occupiedWindowForDate(b, d);
      const key = `${b.staffId}|${d}`;
      const list = occupyingByStaffDate.get(key) || [];
      list.push([timeToMinutes(ws), timeToMinutes(we)]);
      occupyingByStaffDate.set(key, list);
    }
  }

  const availableSlots: Array<{
    slotDate: string;
    startTime: string;
    endTime: string;
    staffId: number;
    staffName: string;
    departmentId: number;
    departmentName: string;
  }> = [];

  for (const dateStr of eachDateInRange(from, to)) {
    const dow = dayOfWeekFromDate(dateStr);
    for (const slot of slots) {
      if (slot.dayOfWeek !== dow) continue;
      const windowStart = timeToMinutes(slot.startTime);
      const windowEnd = timeToMinutes(slot.endTime);
      const intervals = occupyingByStaffDate.get(`${slot.staffId}|${dateStr}`) || [];

      // Clamp + sort overlapping intervals, then subtract them from the window
      const sorted = intervals
        .filter(([s, e]) => e > windowStart && s < windowEnd)
        .map(([s, e]) => [Math.max(s, windowStart), Math.min(e, windowEnd)] as [number, number])
        .sort((a, b) => a[0] - b[0]);

      let cursor = windowStart;
      for (const [s, e] of sorted) {
        if (s > cursor) {
          availableSlots.push({
            slotDate: dateStr,
            startTime: minutesToTime(cursor),
            endTime: minutesToTime(s),
            staffId: slot.staffId,
            staffName: slot.staffName,
            departmentId: slot.departmentId,
            departmentName: slot.departmentName,
          });
        }
        if (e > cursor) cursor = e;
      }
      if (cursor < windowEnd) {
        availableSlots.push({
          slotDate: dateStr,
          startTime: minutesToTime(cursor),
          endTime: minutesToTime(windowEnd),
          staffId: slot.staffId,
          staffName: slot.staffName,
          departmentId: slot.departmentId,
          departmentName: slot.departmentName,
        });
      }
    }
  }

  availableSlots.sort((a, b) =>
    a.slotDate === b.slotDate
      ? a.startTime === b.startTime
        ? a.staffId - b.staffId
        : a.startTime.localeCompare(b.startTime)
      : a.slotDate.localeCompare(b.slotDate)
  );

  return availableSlots;
}

// CRITICAL: Normalize buttons to ALWAYS have 'title' field (NEVER 'text')
// This ensures WHAPI compatibility regardless of source
// MUST strip out 'text' field completely
function normalizeButtons(buttons: any[] | undefined): any[] {
  if (!buttons || !Array.isArray(buttons)) return [];
  return buttons.map((btn: any) => {
    const normalized: any = {
      type: btn.type || "quick_reply",
      id: btn.id,
      title: btn.title || btn.text || "Button",  // Use title if exists, fallback to text, then default
    };
    // Add optional fields but NEVER add 'text'
    if (btn.value !== undefined) normalized.value = btn.value;
    if (btn.url) normalized.url = btn.url;
    if (btn.phone_number) normalized.phone_number = btn.phone_number;
    if (btn.copy_code) normalized.copy_code = btn.copy_code;
    return normalized;
  });
}

/**
 * Check whether WhatsApp has temporarily limited bulk messaging on this WHAPI
 * channel (`GET /business/limits/reachout_timelock`). Only `bulk_messaging`
 * blocks campaigns; other restriction types are left to the provider's own
 * send-time error. Advisory: a failed check never blocks a campaign.
 */
async function whapiBulkTimelockBlock(channel: {
  provider?: string | null;
  whapiChannelToken?: string | null;
}): Promise<{
  error: string;
  code: "BULK_MESSAGING_TIMELOCK";
  restrictionType: "bulk_messaging";
  restrictedUntil: number | null;
} | null> {
  if (channel.provider === "waia" || !channel.whapiChannelToken) return null;
  const timelock = await whapi.getWhapiReachoutTimelock(channel.whapiChannelToken);
  if (!timelock.ok || !timelock.isRestricted || timelock.restrictionType !== "bulk_messaging") {
    return null;
  }
  return {
    error:
      "Bulk messaging is temporarily restricted on this WhatsApp number. " +
      "Individual messages still work; try the campaign again after the restriction ends.",
    code: "BULK_MESSAGING_TIMELOCK",
    restrictionType: "bulk_messaging",
    restrictedUntil: timelock.restrictedUntil,
  };
}

// Helper function to calculate days from billing period
function getDaysFromBillingPeriod(billingPeriod: "MONTHLY" | "QUARTERLY" | "SEMI_ANNUAL" | "ANNUAL"): number {
  switch (billingPeriod) {
    case "MONTHLY":
      return 30;
    case "QUARTERLY":
      return 90;
    case "SEMI_ANNUAL":
      return 180;
    case "ANNUAL":
      return 365;
  }
}

// Helper function to get the effective phonebook limit for a user
async function getPhonebookLimit(userId: number): Promise<number | null> {
  const user = await storage.getUser(userId);
  if (!user) {
    console.log(`[PhonebookLimit] User ${userId} not found`);
    return null;
  }

  // Check if user has an override
  if (user.phonebookLimit !== null && user.phonebookLimit !== undefined) {
    console.log(`[PhonebookLimit] User ${userId} has override: ${user.phonebookLimit}`);
    // Normalize -1 (and other negative values) to null for unlimited
    const normalizedLimit = user.phonebookLimit < 0 ? null : user.phonebookLimit;
    console.log(`[PhonebookLimit] Normalized override: ${normalizedLimit}`);
    return normalizedLimit;
  }

  // Get ALL active subscriptions and use the most permissive limit
  const activeSubscriptions = await db.query.subscriptions.findMany({
    where: (subscriptions, { eq, and }) => and(
      eq(subscriptions.userId, userId),
      eq(subscriptions.status, "ACTIVE")
    ),
  });
  
  if (activeSubscriptions.length === 0) {
    console.log(`[PhonebookLimit] User ${userId} has no active subscription - unlimited`);
    return null; // No subscription = unlimited
  }

  console.log(`[PhonebookLimit] User ${userId} has ${activeSubscriptions.length} active subscriptions`);
  
  // Get all plan limits
  let mostPermissiveLimit: number | null = null;
  
  for (const subscription of activeSubscriptions) {
    const plan = await storage.getPlan(subscription.planId);
    if (!plan) continue;
    
    const planLimit = plan.phonebookLimit ?? null;
    const normalizedPlanLimit = (planLimit !== null && planLimit < 0) ? null : planLimit;
    
    console.log(`[PhonebookLimit] Plan ${plan.name} (ID ${plan.id}) limit: ${normalizedPlanLimit}`);
    
    // If any plan is unlimited, user gets unlimited
    if (normalizedPlanLimit === null) {
      console.log(`[PhonebookLimit] Found unlimited plan - returning unlimited`);
      return null;
    }
    
    // Otherwise, use the highest limit
    if (mostPermissiveLimit === null || normalizedPlanLimit > mostPermissiveLimit) {
      mostPermissiveLimit = normalizedPlanLimit;
    }
  }

  console.log(`[PhonebookLimit] Final most permissive limit: ${mostPermissiveLimit}`);
  return mostPermissiveLimit;
}

// ---------------------------------------------------------------------------
// Coexistence (WAIA) message-status helpers
// ---------------------------------------------------------------------------

/**
 * Recompute a job's counters/status from its messages. Used after an async
 * provider status change so the Outbox reflects the true delivery state.
 */
async function recalcJobFromMessages(jobId: number): Promise<void> {
  const job = await storage.getJob(jobId);
  if (!job || job.status === "PAUSED") return;

  const messages = await storage.getMessagesForJob(jobId);
  let queued = 0, pending = 0, sent = 0, delivered = 0, read = 0, failed = 0, replied = 0;
  for (const message of messages) {
    switch (message.status) {
      case "QUEUED": queued++; break;
      case "PENDING": pending++; break;
      case "SENT": sent++; break;
      case "DELIVERED": delivered++; break;
      case "READ": read++; break;
      case "FAILED": failed++; break;
      case "REPLIED": replied++; break;
    }
  }

  const total = messages.length;
  let status: "QUEUED" | "PROCESSING" | "FAILED" | "PARTIAL" | "READ" | "DELIVERED" | "SENT" = "QUEUED";
  if (queued > 0 || pending > 0) status = "PROCESSING";
  else if (failed === total && total > 0) status = "FAILED";
  else if (failed > 0 && (delivered + read + replied + failed) === total) status = "PARTIAL";
  else if (read === total || replied > 0) status = "READ";
  else if (delivered === total) status = "DELIVERED";
  else if (sent > 0 || delivered > 0 || read > 0) status = "SENT";

  await storage.updateJob(jobId, {
    queued, pending, sent, delivered, read, failed, replied,
    status,
  });
}

/**
 * Persist a provider billing/trial failure on the channel (admin-only `lastError`)
 * and return the end-user-safe message. Non-billing text is scrubbed of the
 * provider brand/URLs but left otherwise intact; `null` in, `null` out.
 */
async function persistAndSanitizeWaiaError(
  channel: { id: number } | null | undefined,
  raw: string | null | undefined
): Promise<string | null> {
  const text = String(raw ?? "").trim();
  if (text && isWaiaBillingError(text) && channel?.id) {
    await storage.updateChannel(channel.id, { lastError: text });
  }
  return publicProviderErrorText(text);
}

export function registerRoutes(app: Express) {
  // ============================================================================
  // PAYPAL INTEGRATION
  // ============================================================================

  // PayPal configuration endpoint - returns environment setting
  app.get("/api/paypal/config", async (req, res) => {
    try {
      const environment = process.env.PAYPAL_ENVIRONMENT || "sandbox";
      res.json({ environment });
    } catch (e) {
      console.error("Failed to get PayPal config", e);
      res.status(500).json({ error: "Failed to get PayPal config" });
    }
  });

  app.get("/paypal/setup", async (req, res) => {
    try {
      await loadPaypalDefault(req, res);
    } catch (error) {
      console.error("PayPal setup error:", error);
      res.status(500).json({ 
        error: "PayPal service unavailable. Please check your PayPal credentials." 
      });
    }
  });

  app.post("/paypal/order", async (req, res) => {
    await createPaypalOrder(req, res);
  });

  app.post("/paypal/order/:orderID/capture", async (req, res) => {
    await capturePaypalOrder(req, res);
  });

  // PayPal Webhook Handler for subscription payments
  app.post("/webhooks/paypal", async (req: Request, res: Response) => {
    try {
      const webhookPayload = req.body;
      const eventType = webhookPayload.event_type;
      const eventId = webhookPayload.id;

      console.log(`[PayPal Webhook] Received event: ${eventType} (ID: ${eventId})`);

      if (!eventId || !eventType) {
        console.error("[PayPal Webhook] Missing event ID or type");
        return res.status(400).json({ error: "Invalid webhook payload" });
      }

      const webhookId = process.env.PAYPAL_WEBHOOK_ID;
      if (!webhookId) {
        console.error("[PayPal Webhook] PAYPAL_WEBHOOK_ID not configured");
        return res.status(500).json({ error: "Webhook not configured" });
      }

      const isValid = await verifyWebhookSignature(req, webhookId);
      if (!isValid) {
        console.error("[PayPal Webhook] Signature verification failed");
        return res.status(401).json({ error: "Unauthorized" });
      }

      let webhookEvent = await storage.getWebhookEvent("paypal", eventId);
      if (webhookEvent && webhookEvent.processed) {
        console.log(`[PayPal Webhook] Event already processed successfully: ${eventId}`);
        return res.status(200).json({ message: "Event already processed" });
      }

      if (!webhookEvent) {
        webhookEvent = await storage.createWebhookEvent({
          provider: "paypal",
          eventId,
          eventType,
          payload: webhookPayload,
        });
      } else {
        console.log(`[PayPal Webhook] Retrying failed event: ${eventId}`);
      }

      if (eventType === "PAYMENT.CAPTURE.COMPLETED") {
        try {
          const resource = webhookPayload.resource;
          const captureId = resource.id;
          const amount = parseFloat(resource.amount.value);
          const currency = resource.amount.currency_code;
          const customId = resource.custom_id;

          console.log(`[PayPal Webhook] Processing payment capture:`, {
            captureId,
            amount,
            currency,
            customId,
          });

          if (!customId) {
            throw new Error("Missing custom_id in payment capture");
          }

          const metadata = JSON.parse(customId);
          const { userId, channelId, planId, subscriptionId } = metadata;

          if (!userId || !channelId || !planId) {
            throw new Error("Invalid custom_id metadata");
          }

          const plan = await storage.getPlan(planId);
          if (!plan) {
            throw new Error(`Plan not found: ${planId}`);
          }

          const user = await storage.getUser(userId);
          if (!user) {
            throw new Error(`User not found: ${userId}`);
          }

          const channel = await storage.getChannel(channelId);
          if (!channel) {
            throw new Error(`Channel not found: ${channelId}`);
          }

          const daysToAdd = plan.daysGranted || 30;

          await db.transaction(async (tx) => {
            const [ledgerEntry] = await tx.insert(schema.ledger).values({
              userId,
              subscriptionId: subscriptionId || null,
              channelId,
              transactionType: "PAYMENT_IN",
              amount: Math.round(amount * 100),
              currency,
              days: daysToAdd,
              description: `PayPal payment for plan: ${plan.name}`,
              providerTxnId: captureId,
              metadata: {
                planId,
                planName: plan.name,
                eventId,
              },
            }).returning();

            const now = new Date();
            const [ledgerRecord] = await tx.insert(schema.channelDaysLedger).values({
              channelId,
              days: daysToAdd,
              source: "PAYPAL",
              subscriptionId: subscriptionId || null,
              metadata: {
                planId,
                planName: plan.name,
                captureId,
                ledgerId: ledgerEntry.id,
              },
            }).returning();

            const currentExpiresAt = channel.expiresAt ? new Date(channel.expiresAt) : null;
            const startDate = currentExpiresAt && currentExpiresAt > now ? currentExpiresAt : now;
            const newExpiresAt = new Date(startDate.getTime() + daysToAdd * 24 * 60 * 60 * 1000);
            const newStatus = "ACTIVE";

            await tx.update(schema.channels)
              .set({
                status: newStatus,
                activeFrom: channel.activeFrom || now,
                expiresAt: newExpiresAt,
                daysRemaining: daysToAdd,
                lastExtendedAt: now,
                updatedAt: now,
              })
              .where(eq(schema.channels.id, channelId));

            if (subscriptionId) {
              await tx.update(schema.subscriptions)
                .set({ status: "ACTIVE" })
                .where(eq(schema.subscriptions.id, subscriptionId));
            }

            await tx.insert(schema.auditLogs).values({
              actorUserId: null,
              action: "PAYPAL_PAYMENT_COMPLETED",
              meta: {
                entity: "subscription",
                userId,
                channelId,
                planId,
                subscriptionId,
                amount,
                currency,
                daysAdded: daysToAdd,
                captureId,
              },
            });
          });

          await storage.markWebhookProcessed(webhookEvent.id);
          console.log(`[PayPal Webhook] Payment processed successfully for channel ${channelId}`);
        } catch (error: any) {
          console.error("[PayPal Webhook] Processing error:", error);
          return res.status(500).json({ error: "Failed to process payment" });
        }
      } else {
        console.log(`[PayPal Webhook] Ignoring event type: ${eventType}`);
        await storage.markWebhookProcessed(webhookEvent.id);
      }

      res.status(200).json({ message: "Webhook processed" });
    } catch (error: any) {
      console.error("[PayPal Webhook] Unexpected error:", error);
      res.status(500).json({ error: "Webhook processing failed" });
    }
  });

  // ============================================================================
  // AUTHENTICATION
  // ============================================================================

  // Register
  app.post("/api/auth/register", async (req: Request, res: Response) => {
    try {
      const { name, email, password } = req.body;

      if (!name || !email || !password) {
        return res.status(400).json({ error: "Missing required fields" });
      }

      const existing = await storage.getUserByEmail(email);
      if (existing) {
        return res.status(409).json({ error: "Email already registered" });
      }

      const passwordHash = await hashPassword(password);
      const user = await storage.createUser({
        name,
        email,
        passwordHash,
        role: "user",
        daysBalance: 0,
        status: "active",
      });

      const token = generateToken(user.id);
      res.cookie("token", token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
      });

      const { passwordHash: _, ...userWithoutPassword } = user;
      res.json({ user: userWithoutPassword, token });
    } catch (error: any) {
      console.error("Registration error:", error);
      res.status(500).json({ error: "Registration failed" });
    }
  });

  // Login
  app.post("/api/auth/login", async (req: Request, res: Response) => {
    try {
      const { email, password } = req.body;

      if (!email || !password) {
        return res.status(400).json({ error: "Missing credentials" });
      }

      const user = await storage.getUserByEmail(email);
      if (!user) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      const valid = await comparePassword(password, user.passwordHash);
      if (!valid) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      // Check if user — or the account that owns it — is banned or suspended.
      // Agents have no plan or channels of their own, so a suspended owner must
      // not be able to log one in.
      const accountBlock = await resolveAccountBlock(user);
      if (accountBlock) {
        return res.status(403).json({
          error: "Account suspended",
          message:
            accountBlock === "owner"
              ? "The account that owns this login has been suspended. Please contact support for assistance."
              : "Your account has been suspended. Please contact support for assistance.",
        });
      }

      // Single-session: bump sessionVersion so previously issued tokens die.
      const sessionVersion = (user.sessionVersion ?? 0) + 1;
      await storage.updateUser(user.id, { sessionVersion });

      // "Remember me" decides the session length: 30 days when checked, one day
      // otherwise. The JWT payload carries the choice so the token and the
      // cookie always expire together.
      const rememberMe = req.body?.rememberMe === true || req.body?.rememberMe === "true";

      const token = generateToken(user.id, { sessionVersion, rememberMe });
      res.cookie("token", token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: sessionCookieMaxAgeMs(rememberMe),
      });

      const { passwordHash: _, ...userWithoutPassword } = user;
      res.json({ user: userWithoutPassword, token });
    } catch (error: any) {
      console.error("Login error:", error);
      res.status(500).json({ error: "Login failed" });
    }
  });

  // Logout
  app.post("/api/auth/logout", (req: Request, res: Response) => {
    res.clearCookie("token");
    res.json({ success: true });
  });

  // ---- PWA push notifications ---------------------------------------------

  // The VAPID public key is not secret; the browser needs it to subscribe.
  app.get("/api/push/vapid-public-key", (_req: Request, res: Response) => {
    const publicKey = vapidPublicKey();
    if (!publicKey || !isPushConfigured()) {
      return res.status(503).json({ error: "Push notifications are not configured" });
    }
    res.json({ publicKey });
  });

  // Store a device subscription for the signed-in identity (owner or agent),
  // so channel-scoped fan-out can tell whose device this is. An agent is
  // notified only for channels their `users.channelIds` allows.
  app.post("/api/push/subscribe", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const sub = req.body?.subscription ?? req.body;
      const endpoint = typeof sub?.endpoint === "string" ? sub.endpoint : "";
      const p256dh = sub?.keys?.p256dh;
      const auth = sub?.keys?.auth;

      if (!endpoint || typeof p256dh !== "string" || typeof auth !== "string") {
        return res.status(400).json({ error: "Invalid push subscription" });
      }

      await saveSubscription(
        identityUserId(req),
        endpoint,
        { p256dh, auth },
        req.headers["user-agent"]
      );
      res.json({ success: true });
    } catch (error: any) {
      console.error("Push subscribe error:", error);
      res.status(500).json({ error: "Failed to save push subscription" });
    }
  });

  // Remove a device subscription (opt-out).
  app.post("/api/push/unsubscribe", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const endpoint = typeof req.body?.endpoint === "string" ? req.body.endpoint : "";
      if (!endpoint) {
        return res.status(400).json({ error: "Missing endpoint" });
      }
      await deleteSubscription(endpoint);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Push unsubscribe error:", error);
      res.status(500).json({ error: "Failed to remove push subscription" });
    }
  });

  // Get current user with enriched data
  app.get("/api/me", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      // Determine which user's data to return.
      // - Impersonating: the impersonated user's data (admin context).
      // - Agent: the agent's identity, but the OWNER's plan/data (tenant).
      // - Otherwise: the logged-in user.
      const identityUser = req.impersonatedUser || req.user!;
      const tenantUserId =
        req.impersonatedUser?.id || req.user?.parentUserId || req.userId!;

      const user = await storage.getUser(tenantUserId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // Get current subscription and plan for the tenant (owner) account
      const subscription = await storage.getActiveSubscriptionForUser(user.id);
      const currentPlan = subscription ? await storage.getPlan(subscription.planId) : undefined;

      // Default matrix for accounts without a subscription (used as the base
      // only when there is no plan).
      const pageAccessSetting = subscription ? null : await storage.getSetting("default_page_access");
      let defaultPageAccess: unknown = {};
      if (pageAccessSetting?.value) {
        try {
          defaultPageAccess = JSON.parse(pageAccessSetting.value);
        } catch {
          defaultPageAccess = {};
        }
      } else if (!subscription) {
        defaultPageAccess = {
          dashboard: true,
          channels: false,
          safetyMeter: false,
          send: false,
          templates: false,
          workflows: false,
          outbox: false,
          logs: false,
          bulkLogs: false,
          pricing: true,
          phonebooks: false,
          settings: false,
          balances: false,
          whapiSettings: false,
          bookingScheduler: false,
          labelLogs: false,
        };
      }

      // plan matrix ← legacy subscription overrides ← per-user overrides.
      // Per-user overrides win, including an explicit `false`.
      const { effectivePageAccess, overrides: pageAccessOverrides, hasOverrides } =
        computePageAccess({
          plan: currentPlan ?? null,
          subscription,
          user,
          fallback: defaultPageAccess,
        });

      // Get channels count for the effective user
      const channels = await storage.getChannelsForUser(user.id);
      const channelsUsed = channels.length;
      const channelsLimit = currentPlan?.channelsLimit || 0;

      // Calculate total days remaining from all channels
      const totalDaysRemaining = channels.reduce((sum, channel) => {
        return sum + (channel.daysRemaining || 0);
      }, 0);

      // Calculate messages sent today for the effective user
      // Get start and end of today in UTC
      const startOfToday = new Date();
      startOfToday.setUTCHours(0, 0, 0, 0);
      
      const startOfTomorrow = new Date(startOfToday);
      startOfTomorrow.setUTCDate(startOfTomorrow.getUTCDate() + 1);
      
      // Query all jobs created today for this user and sum their total field
      const todayJobs = await db
        .select({
          totalMessages: sql<number>`COALESCE(SUM(${jobs.total}), 0)`,
        })
        .from(jobs)
        .where(
          and(
            eq(jobs.userId, user.id),
            gte(jobs.createdAt, startOfToday),
            sql`${jobs.createdAt} < ${startOfTomorrow}`
          )
        );
      
      const messagesSentToday = Number(todayJobs[0]?.totalMessages || 0);

      const { passwordHash: _, ...tenantWithoutPassword } = user;

      // Build response. Identity fields come from the logged-in (or impersonated)
      // user; plan/limits/overrides come from the tenant (owner) account.
      const response: any = {
        ...tenantWithoutPassword,
        id: identityUser.id,
        name: identityUser.name,
        email: identityUser.email,
        role: identityUser.role,
        // The signed-in user's own role (the admin stays an admin even while
        // impersonating a tenant), so admin-only controls render correctly.
        isAdmin: req.user?.role === "admin",
        status: identityUser.status,
        createdAt: identityUser.createdAt,
        isAgent: identityUser.role === "agent" || identityUser.parentUserId != null,
        parentUserId: identityUser.parentUserId ?? null,
        // Channel access belongs to the signed-in identity, not the tenant owner.
        channelIds: identityUser.channelIds ?? null,
        inboxAccess: !!currentPlan?.inboxAccess,
        newsletterAccess: !!currentPlan?.newsletterAccess,
        agentLimit: currentPlan?.agentLimit ?? 0,
        aiStudioAccess: !!currentPlan?.aiStudioAccess,
        bulkActions: !!currentPlan?.bulkActions,
        chatbotHandover: !!currentPlan?.chatbotHandover,
        mediaUploadLimit: currentPlan?.mediaUploadLimit ?? -1,
        workflowLimit: currentPlan?.workflowLimit ?? -1,
        dailySingleMessages: currentPlan?.dailyMessagesLimit ?? -1,
        dailyBulkMessages: currentPlan?.bulkMessagesLimit ?? -1,
        contactExport:
          !!currentPlan?.contactExportEnabled || (user.contactExportAllowed !== false),
        daysBalance: totalDaysRemaining,
        currentSubscription: subscription,
        currentPlan,
        effectivePageAccess,
        pageAccessOverrides,
        hasPageAccessOverrides: hasOverrides,
        channelsUsed,
        channelsLimit,
        allowedChannelTypes: normalizeAllowedChannelTypes(currentPlan?.allowedChannelTypes),
        apiAccess: !!currentPlan?.apiAccess,
        messagesSentToday,
        features: {
          coexistence: featureEnabled(user, currentPlan, "coexistence"),
        },
      };

      // Add impersonation metadata when impersonating
      if (req.isImpersonating && req.user) {
        response.impersonation = {
          isImpersonating: true,
          admin: {
            id: req.userId,
            name: req.user.name,
            email: req.user.email,
          },
        };
      }

      res.json(response);
    } catch (error: any) {
      console.error("Get user error:", error);
      res.status(500).json({ error: "Failed to get user data" });
    }
  });

  // ============================================================================
  // ADAPTIVE DASHBOARD STATS
  // ============================================================================
  //
  // Aggregates today's activity across both the Inbox (chat_messages +
  // chat_contacts) and campaigns (jobs + messages) for the effective (tenant)
  // user. The client uses `inboxAccess` to decide which KPIs to render.
  app.get("/api/dashboard/stats", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = getEffectiveUserId(req);
      const startOfToday = new Date();
      startOfToday.setUTCHours(0, 0, 0, 0);
      const startOfTomorrow = new Date(startOfToday);
      startOfTomorrow.setUTCDate(startOfTomorrow.getUTCDate() + 1);

      // A real conversation message: not a private note, not a call log.
      const realMessage = sql`is_private = false AND (message_type IS NULL OR message_type NOT IN ('call', 'note'))`;

      // Run a query and return its first row (or an empty object).
      const firstRow = async (query: any): Promise<Record<string, any>> => {
        const result: any = await db.execute(query);
        return (result.rows ?? [])[0] ?? {};
      };

      // 1) messagesToday = chat_messages (in + out) + campaign messages, today.
      const chatToday = await firstRow(sql`
        SELECT COUNT(*)::int AS n FROM chat_messages
        WHERE user_id = ${userId}
          AND created_at >= ${startOfToday} AND created_at < ${startOfTomorrow}
          AND ${realMessage}
      `);
      const campaignToday = await firstRow(sql`
        SELECT COUNT(*)::int AS n
        FROM messages m JOIN jobs j ON j.id = m.job_id
        WHERE j.user_id = ${userId}
          AND m.created_at >= ${startOfToday} AND m.created_at < ${startOfTomorrow}
      `);
      const messagesToday = Number(chatToday.n ?? 0) + Number(campaignToday.n ?? 0);

      // 2) activeChats / unassignedChats / agentHandled (open 1:1 conversations).
      const conversations = await firstRow(sql`
        SELECT
          COUNT(*) FILTER (
            WHERE COALESCE(status, 'open') = 'open' AND (COALESCE(is_group, false) = false AND contact_phone !~ '^[0-9]{16,}$' AND contact_phone !~ '^120363[0-9]{6,}$')
          )::int AS "activeChats",
          COUNT(*) FILTER (
            WHERE COALESCE(status, 'open') = 'open' AND (COALESCE(is_group, false) = false AND contact_phone !~ '^[0-9]{16,}$' AND contact_phone !~ '^120363[0-9]{6,}$')
              AND assigned_to IS NULL
          )::int AS "unassignedChats",
          COUNT(*) FILTER (
            WHERE COALESCE(status, 'open') = 'open' AND (COALESCE(is_group, false) = false AND contact_phone !~ '^[0-9]{16,}$' AND contact_phone !~ '^120363[0-9]{6,}$')
              AND assigned_to IS NOT NULL
          )::int AS "agentHandled"
        FROM chat_contacts
        WHERE user_id = ${userId}
      `);

      // 3) avgResponseTime: first inbound today → first reply after it, per chat.
      const resp = await firstRow(sql`
        WITH inbound_first AS (
          SELECT channel_id, contact_phone, MIN(created_at) AS first_in
          FROM chat_messages
          WHERE user_id = ${userId}
            AND direction = 'in' AND ${realMessage}
            AND created_at >= ${startOfToday} AND created_at < ${startOfTomorrow}
          GROUP BY channel_id, contact_phone
        ),
        first_reply AS (
          SELECT i.channel_id, i.contact_phone, MIN(m.created_at) AS first_out
          FROM inbound_first i
          JOIN chat_messages m
            ON m.channel_id = i.channel_id AND m.contact_phone = i.contact_phone
          WHERE m.user_id = ${userId}
            AND m.direction = 'out' AND m.is_private = false
            AND m.created_at > i.first_in
          GROUP BY i.channel_id, i.contact_phone
        )
        SELECT COALESCE(
          ROUND(AVG(EXTRACT(EPOCH FROM (r.first_out - i.first_in))))::int, 0
        ) AS "avgSeconds"
        FROM inbound_first i
        JOIN first_reply r
          ON r.channel_id = i.channel_id AND r.contact_phone = i.contact_phone
      `);

      // 4) chatbotHandled: bot still active AND the last real message is from the bot.
      const chatbot = await firstRow(sql`
        WITH bot_last AS (
          SELECT DISTINCT ON (channel_id, contact_phone) channel_id, contact_phone, sender
          FROM chat_messages
          WHERE user_id = ${userId} AND ${realMessage}
          ORDER BY channel_id, contact_phone, created_at DESC, id DESC
        )
        SELECT COUNT(*)::int AS n
        FROM chat_contacts ct
        JOIN bot_last bl ON bl.channel_id = ct.channel_id AND bl.contact_phone = ct.contact_phone
        WHERE ct.user_id = ${userId}
          AND COALESCE(ct.is_bot_active, false) = true
          AND COALESCE(ct.is_group, false) = false
          AND ct.contact_phone !~ '^[0-9]{16,}$'
          AND ct.contact_phone !~ '^120363[0-9]{6,}$'
          AND bl.sender = 'bot'
      `);

      // 5) deliveriesToday / failedToday: outbound chat + campaign messages.
      const chatDelivery = await firstRow(sql`
        SELECT
          COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered,
          COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
        FROM chat_messages
        WHERE user_id = ${userId}
          AND direction = 'out'
          AND created_at >= ${startOfToday} AND created_at < ${startOfTomorrow}
      `);
      const campaignDelivery = await firstRow(sql`
        SELECT
          COUNT(*) FILTER (WHERE m.status = 'DELIVERED')::int AS delivered,
          COUNT(*) FILTER (WHERE m.status = 'FAILED')::int AS failed
        FROM messages m JOIN jobs j ON j.id = m.job_id
        WHERE j.user_id = ${userId}
          AND m.created_at >= ${startOfToday} AND m.created_at < ${startOfTomorrow}
      `);

      const deliveriesToday = Number(chatDelivery.delivered ?? 0) + Number(campaignDelivery.delivered ?? 0);
      const failedToday = Number(chatDelivery.failed ?? 0) + Number(campaignDelivery.failed ?? 0);

      res.json({
        messagesToday,
        activeChats: Number(conversations.activeChats ?? 0),
        unassignedChats: Number(conversations.unassignedChats ?? 0),
        avgResponseTime: Number(resp.avgSeconds ?? 0),
        chatbotHandled: Number(chatbot.n ?? 0),
        agentHandled: Number(conversations.agentHandled ?? 0),
        deliveriesToday,
        failedToday,
      });
    } catch (error: any) {
      console.error("Dashboard stats error:", error);
      res.status(500).json({ error: "Failed to load dashboard stats" });
    }
  });

  // ============================================================================
  // PLANS & SUBSCRIPTIONS
  // ============================================================================

  // Get all plans
  app.get("/api/plans", async (req: Request, res: Response) => {
    try {
      const plans = await storage.getPlans();
      console.log("[GET /api/plans] Returning plans with limits:", plans.map(p => ({ 
        id: p.id, 
        name: p.name,
        channelsLimit: p.channelsLimit,
        chatbotsLimit: p.chatbotsLimit,
        phonebookLimit: p.phonebookLimit,
        dailyMessagesLimit: p.dailyMessagesLimit,
        bulkMessagesLimit: p.bulkMessagesLimit
      })));
      res.json(plans);
    } catch (error: any) {
      console.error("Get plans error:", error);
      res.status(500).json({ error: "Failed to fetch plans" });
    }
  });

  // Subscribe to a plan (direct or PayPal)
  app.post("/api/subscribe", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { planId, durationType } = req.body;

      const plan = await storage.getPlan(planId);
      if (!plan) {
        return res.status(404).json({ error: "Plan not found" });
      }

      // Calculate days based on duration type
      let days = getDaysFromBillingPeriod(plan.billingPeriod);
      if (durationType === "QUARTERLY") {
        days = getDaysFromBillingPeriod(plan.billingPeriod) * 3;
      } else if (durationType === "SEMI_ANNUAL") {
        days = getDaysFromBillingPeriod(plan.billingPeriod) * 6;
      } else if (durationType === "ANNUAL") {
        days = getDaysFromBillingPeriod(plan.billingPeriod) * 12;
      }

      // Create subscription
      const subscription = await storage.createSubscription({
        userId: req.userId!,
        planId: plan.id,
        status: "ACTIVE",
        durationType: durationType || "MONTHLY",
        provider: "DIRECT",
      });

      // Add days to user balance
      const user = await storage.getUser(req.userId!);
      if (user) {
        await storage.updateUser(req.userId!, {
          daysBalance: (user.daysBalance || 0) + days,
          status: "active",
        });
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "SUBSCRIBE",
        meta: { 
          entity: "subscription",
          entityId: subscription.id,
          planId, 
          durationType, 
          days 
        },
      });

      res.json({ subscription, daysAdded: days });
    } catch (error: any) {
      console.error("Subscribe error:", error);
      res.status(500).json({ error: "Subscription failed" });
    }
  });

  // Confirm PayPal subscription payment
  app.post("/api/subscribe/paypal/confirm", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      // Validate request body
      const validationResult = z.object({
        planId: z.number(),
        durationType: z.enum(["MONTHLY", "QUARTERLY", "SEMI_ANNUAL", "ANNUAL"]),
        orderId: z.string().min(1),
        termsVersion: z.string().min(1, "Terms acceptance is required"),
      }).safeParse(req.body);

      if (!validationResult.success) {
        return res.status(400).json({ 
          error: "Validation failed", 
          details: validationResult.error.flatten() 
        });
      }

      const { planId, durationType, orderId, termsVersion } = validationResult.data;

      // Check for duplicate transaction (idempotency)
      const existingSubscription = await storage.getActiveSubscriptionForUser(req.userId!);
      if (existingSubscription && existingSubscription.transactionId === orderId) {
        return res.status(409).json({ error: "This payment has already been processed" });
      }

      // Verify payment with PayPal servers
      const verification = await verifyPayPalOrder(orderId);
      
      if (!verification.success || verification.status !== "COMPLETED") {
        return res.status(400).json({ error: "Payment verification failed or not completed" });
      }

      const plan = await storage.getPlan(planId);
      if (!plan) {
        return res.status(404).json({ error: "Plan not found" });
      }

      // Calculate price and days based on duration type
      let durationMultiplier = 1;
      let discountMultiplier = 1;
      let days = getDaysFromBillingPeriod(plan.billingPeriod);
      
      if (durationType === "QUARTERLY") {
        durationMultiplier = 3;
        discountMultiplier = 1 - ((plan.quarterlyDiscountPercent || 0) / 100); // Use plan's quarterly discount
        days = getDaysFromBillingPeriod(plan.billingPeriod) * 3;
      } else if (durationType === "SEMI_ANNUAL") {
        durationMultiplier = 6;
        discountMultiplier = 1 - ((plan.semiAnnualDiscountPercent || 5) / 100); // Use plan's semi-annual discount
        days = getDaysFromBillingPeriod(plan.billingPeriod) * 6;
      } else if (durationType === "ANNUAL") {
        durationMultiplier = 12;
        discountMultiplier = 1 - ((plan.annualDiscountPercent || 10) / 100); // Use plan's annual discount
        days = getDaysFromBillingPeriod(plan.billingPeriod) * 12;
      }

      // Verify payment amount matches expected price for duration (with discount)
      const expectedAmount = plan.price ? ((plan.price * durationMultiplier * discountMultiplier) / 100).toFixed(2) : "0"; // Convert cents to dollars
      if (verification.amount !== expectedAmount || verification.currency !== plan.currency) {
        return res.status(400).json({ 
          error: "Payment amount mismatch", 
          details: `Expected ${expectedAmount} ${plan.currency} for ${durationType}, got ${verification.amount} ${verification.currency}` 
        });
      }

      // Check if admin balance pool has enough days
      const mainBalance = await storage.getMainDaysBalance();
      if (mainBalance < days) {
        return res.status(400).json({ 
          error: "Insufficient admin balance", 
          details: `Admin pool has ${mainBalance} days, but ${days} days are needed for this subscription. Please contact support.` 
        });
      }

      // Get user and their channels
      const user = await storage.getUser(req.userId!);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const userChannels = await storage.getChannelsForUser(req.userId!);
      if (userChannels.length === 0) {
        return res.status(400).json({ 
          error: "No channels found", 
          details: "Please create a channel before subscribing." 
        });
      }

      // Get the first active or pending channel
      const targetChannel = userChannels.find(c => c.status === "ACTIVE" || c.status === "PENDING") || userChannels[0];

      // Deduct from admin balance pool FIRST (atomic operation)
      const newMainBalance = await storage.updateMainDaysBalance(-days);

      // Create balance transaction for audit trail
      const balanceTransaction = await storage.createBalanceTransaction({
        type: "allocate",
        days,
        channelId: targetChannel.id,
        userId: req.userId!,
        note: `PayPal subscription - ${plan.name} (${durationType}, ${days} days)`,
      });

      // Create subscription with PayPal details
      const subscription = await storage.createSubscription({
        userId: req.userId!,
        planId: plan.id,
        status: "ACTIVE",
        durationType: durationType || "MONTHLY",
        provider: "PAYPAL",
        transactionId: orderId,
        termsVersion,
        agreedAt: new Date(),
      });

      // Call WHAPI API to extend the channel. Coexistence (WAIA) channels have
      // no WHAPI identity: skip the provider call and activate locally.
      let whapiResponse = null;
      try {
        if (targetChannel.provider === "waia") {
          // Coexistence channel — no WHAPI channel to create/extend.
        } else if (!targetChannel.whapiChannelId && targetChannel.status === "PENDING") {
          // PENDING channel - create new WHAPI channel
          console.log("Creating new WHAPI channel for PayPal subscription:", targetChannel.label);
          whapiResponse = await whapi.createWhapiChannel(targetChannel.label, targetChannel.phone);
          
          // Store WHAPI metadata
          await storage.updateChannel(targetChannel.id, {
            whapiChannelId: whapiResponse.id,
            whapiChannelToken: whapiResponse.token,
            phone: whapiResponse.phone || targetChannel.phone,
            whapiStatus: whapiResponse.status,
            stopped: whapiResponse.stopped || false,
            creationTS: whapiResponse.creationTS ? new Date(whapiResponse.creationTS) : null,
            activeTill: whapiResponse.activeTill ? new Date(whapiResponse.activeTill) : null,
          });
        } else if (targetChannel.whapiChannelId) {
          // Existing channel - extend days via WHAPI API
          console.log("Extending WHAPI channel via PayPal:", targetChannel.whapiChannelId);
          whapiResponse = await whapi.extendWhapiChannel(
            targetChannel.whapiChannelId, 
            days, 
            `PayPal subscription for ${user.email}`
          );
        }
      } catch (whapiError: any) {
        console.error("WHAPI API failed during PayPal subscription:", whapiError.message);
        
        // Rollback: refund to main balance, delete transaction, and cancel subscription
        await storage.updateMainDaysBalance(days);
        await storage.deleteBalanceTransaction(balanceTransaction.id);
        await storage.updateSubscription(subscription.id, { status: "CANCELLED" });
        
        return res.status(500).json({ 
          error: "Failed to activate channel", 
          details: neutralSyncError(whapiError.message)
        });
      }

      // Add days to channel ledger (this updates channel status and expiry)
      await storage.addDaysToChannel({
        channelId: targetChannel.id,
        days,
        source: "PAYPAL",
        balanceTransactionId: balanceTransaction.id,
        subscriptionId: subscription.id,
        metadata: {
          orderId,
          planId,
          durationType,
        },
      });

      // Update WHAPI status if we got a response
      if (whapiResponse) {
        await storage.updateChannel(targetChannel.id, {
          whapiStatus: whapiResponse.status,
          activeTill: whapiResponse.activeTill ? new Date(whapiResponse.activeTill) : null,
        });
      }

      // Update user status to active
      await storage.updateUser(req.userId!, {
        daysBalance: (user.daysBalance || 0) + days,
        status: "active",
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "SUBSCRIBE",
        meta: { 
          entity: "subscription",
          entityId: subscription.id,
          planId, 
          durationType, 
          days, 
          provider: "PAYPAL", 
          orderId, 
          verified: true,
          amount: verification.amount,
          currency: verification.currency,
          payerEmail: verification.payerEmail,
          mainBalanceBefore: mainBalance,
          mainBalanceAfter: newMainBalance,
          channelId: targetChannel.id,
          whapiExtended: !!whapiResponse
        },
      });

      res.json({ subscription, daysAdded: days, channelExtended: true });
    } catch (error: any) {
      console.error("PayPal subscription error:", error);
      res.status(500).json({ error: "PayPal subscription failed" });
    }
  });

  // Submit offline payment (including quote requests and demo bookings)
  app.post("/api/subscribe/offline", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      console.log("[OfflinePayment] Received request body:", JSON.stringify(req.body, null, 2));
      
      // Validate request body with type field explicitly allowed
      const validationResult = insertOfflinePaymentSchema.extend({ 
        userId: z.number(),
        type: z.enum(["OFFLINE_PAYMENT", "FREE_TRIAL"]).optional(),
        termsVersion: z.preprocess(
          val => val == null ? undefined : String(val),
          z.string().optional()
        )
      }).safeParse({
        ...req.body,
        userId: req.userId!,
        status: "PENDING"
      });

      if (!validationResult.success) {
        console.log("[OfflinePayment] Validation failed:", JSON.stringify(validationResult.error.flatten(), null, 2));
        return res.status(400).json({ 
          error: "Validation failed", 
          details: validationResult.error.flatten() 
        });
      }
      
      console.log("[OfflinePayment] Validation successful, data:", JSON.stringify(validationResult.data, null, 2));

      const { planId, amount, currency, reference, proofUrl, requestType, metadata, termsVersion, couponCode } = validationResult.data;
      const submittedDurationType = (validationResult.data as any).durationType;
      const paymentType = (validationResult.data as any).type || "OFFLINE_PAYMENT"; // FREE_TRIAL or OFFLINE_PAYMENT

      // Validate terms acceptance (not required for FREE_TRIAL)
      if (paymentType !== "FREE_TRIAL" && !termsVersion) {
        return res.status(400).json({ error: "Terms acceptance is required" });
      }

      // Validate proofUrl to prevent XSS attacks
      if (proofUrl) {
        if (!proofUrl.startsWith('data:')) {
          return res.status(400).json({ error: "Invalid proof file format. Only base64 data URIs are allowed." });
        }
        // Check file size (5MB limit for base64)
        if (proofUrl.length > 7000000) { // ~5MB in base64
          return res.status(400).json({ error: "Proof file is too large. Maximum size is 5MB." });
        }
      }

      const plan = await storage.getPlan(planId);
      if (!plan) {
        return res.status(404).json({ error: "Plan not found" });
      }

      // Get duration type for record-keeping
      const durationType = submittedDurationType || "MONTHLY";

      // Basic validation only - require positive amount
      // Offline payments are manually reviewed by admin, so strict price validation is not needed
      // Admin can verify the amount during approval process
      if (paymentType !== "FREE_TRIAL") {
        if (!amount || amount <= 0) {
          return res.status(400).json({ error: "Amount must be a positive number" });
        }
        
        // Validate coupon if provided (just check validity, not amount calculation)
        if (couponCode) {
          const couponValidation = await storage.validateCoupon(couponCode, req.userId!, planId);
          if (!couponValidation.valid) {
            return res.status(400).json({ error: couponValidation.message });
          }
        }
        
        // Log the submission for admin review (no blocking)
        console.log(`[OfflinePayment] Submitted: planId=${planId}, amount=${amount}, currency=${currency}, durationType=${durationType}, couponCode=${couponCode || 'none'}`);
      }

      const payment = await storage.createOfflinePayment({
        userId: req.userId!,
        planId,
        type: paymentType,
        amount,
        currency: currency || "USD",
        reference,
        proofUrl,
        couponCode: couponCode || undefined,
        requestType: requestType || "PAID",
        metadata,
        termsVersion,
        status: "PENDING",
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "OFFLINE_PAYMENT_SUBMIT",
        meta: {
          entity: "offline_payment",
          entityId: payment.id,
          planId,
          amount,
          currency,
          requestType: requestType || "PAID",
          metadata
        },
      });

      res.json(payment);
    } catch (error: any) {
      console.error("Offline payment error:", error);
      res.status(500).json({ error: "Failed to submit payment" });
    }
  });

  // ============================================================================
  // CHANNELS
  // ============================================================================

  // Get user channels
  app.get("/api/channels", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const channels = await storage.getChannelsForUser(effectiveUserId);
      
      // Check for expired channels in real-time and update status if needed
      const now = new Date();
      const updatedChannels = [];
      
      for (const channel of channels) {
        let updatedChannel = channel;

        // Demo account self-healing: if the demo channel is found PAUSED (e.g. by a
        // historical pause, an Admin action, or a stale state), revive it on read.
        // This complements the 6 pause-guards: those prevent future pauses, this
        // undoes any pause that already happened. Normal users are unaffected (the
        // email never matches).
        if (channel.status === "PAUSED" && isSubscriptionExempt(req.impersonatedUser?.email ?? req.user?.email)) {
          await storage.updateChannel(channel.id, {
            status: "ACTIVE",
            daysRemaining: 0,
            whapiStatus: "stopped",
          });
          channel.status = "ACTIVE";
        }

        // If channel is ACTIVE but expired, mark as PAUSED and logout
        // (the demo account is never paused by the subscription check)
        if (channel.status === "ACTIVE" && channel.expiresAt && new Date(channel.expiresAt) <= now
          && !isSubscriptionExempt(req.impersonatedUser?.email ?? req.user?.email)) {
          // Logout from WhatsApp if still connected
          if (channel.whapiChannelToken) {
            try {
              await whapi.logoutChannel(channel.whapiChannelToken);
              console.log(`Auto-logged out expired channel: ${channel.label}`);
            } catch (error) {
              console.error(`Failed to logout expired channel ${channel.label}:`, error);
            }
          }
          
          // Update channel to PAUSED
          const pausedChannel = await storage.updateChannel(channel.id, {
            status: "PAUSED",
            daysRemaining: 0,
            authStatus: "PENDING",
            whapiStatus: "stopped",
          });
          
          if (pausedChannel) {
            updatedChannel = pausedChannel;
          }
          
          // Log expiration
          await storage.createAuditLog({
            actorUserId: req.userId!,
            action: "CHANNEL_EXPIRED",
            meta: {
              channelId: channel.id,
              channelLabel: channel.label,
              expiresAt: channel.expiresAt,
            },
          });
        }
        
        updatedChannels.push(updatedChannel);
      }

      // Channel-level access: an agent only sees the channels they were granted.
      // Owners/admins (or agents with no channelIds) see every channel.
      const allowedChannelIds = await resolveAllowedChannelIds(getIdentityUserId(req));
      const visible =
        allowedChannelIds === null
          ? updatedChannels
          : updatedChannels.filter((channel) => allowedChannelIds.includes(channel.id));

      // White-label guard: `lastError` is the raw upstream text and must never
      // reach an end user. They get a boolean instead so the UI can show the
      // neutral "sending is paused" notice without leaking the provider.
      const isAdmin = req.user?.role === "admin";
      res.json(
        visible.map((channel) => {
          if (isAdmin) {
            return {
              ...channel,
              sendBlocked: isWaiaBillingError(channel.lastError),
            };
          }
          const safe: any = {
            ...channel,
            sendBlocked: isWaiaBillingError(channel.lastError),
          };
          delete safe.lastError;
          return safe;
        })
      );
    } catch (error: any) {
      console.error("Get channels error:", error);
      res.status(500).json({ error: "Failed to fetch channels" });
    }
  });

  // Create channel
  app.post("/api/channels", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      // Validate request body
      const validationResult = insertChannelSchema.extend({ userId: z.number() }).safeParse({
        ...req.body,
        userId: effectiveUserId
      });

      if (!validationResult.success) {
        return res.status(400).json({ 
          error: "Validation failed", 
          details: validationResult.error.flatten() 
        });
      }

      const { label, phone } = validationResult.data;

      // Check subscription and limits
      const user = await storage.getUser(effectiveUserId);
      const subscription = await storage.getActiveSubscriptionForUser(effectiveUserId);

      if (!subscription) {
        return res.status(403).json({ error: "Active subscription required" });
      }

      const plan = await storage.getPlan(subscription.planId);
      if (!plan) {
        return res.status(404).json({ error: "Plan not found" });
      }

      // The plan decides which channel types may be created (QR vs Coexistence).
      if (!planAllowsProvider(plan, "whapi")) {
        return res.status(403).json({
          error: channelTypeUpgradeMessage("whapi"),
          code: "PLAN_CHANNEL_TYPE_NOT_ALLOWED",
        });
      }

      const existingChannels = await storage.getChannelsForUser(effectiveUserId);
      if (existingChannels.length >= plan.channelsLimit) {
        return res.status(403).json({ error: "Channel limit reached for your plan" });
      }

      // Create WHAPI channel (required - no fallback)
      // Note: Days balance is NOT required for channel creation, only for activation/extension
      let whapiResponse;
      try {
        whapiResponse = await whapi.createWhapiChannel(label, phone);
        console.log("WHAPI channel created successfully with ID:", whapiResponse.id);
      } catch (whapiError: any) {
        console.error("WHAPI channel creation failed:", whapiError.message);
        return res.status(500).json({ 
          error: "Failed to create channel", 
          details: neutralSyncError(whapiError.message)
        });
      }

      // Ask WhatsApp to cache the full history before the user scans the QR
      // code. Doing it now avoids the "reconnect required" step later; if the
      // call fails the channel still works, just with a shorter cache.
      try {
        const fullHistory = await whapi.setWhapiFullHistory(whapiResponse.token, true);
        if (!fullHistory.ok) {
          console.warn("Could not enable full history for new channel:", whapiResponse.id);
        }
      } catch (fullHistoryError: any) {
        console.warn("Full history setup failed:", fullHistoryError?.message || fullHistoryError);
      }

      // Point the channel's live deliveries at the inbox receiver right away.
      // A channel with no webhook only answers history pulls, so new messages
      // would stay invisible in the Inbox until someone clicked "Load More".
      try {
        const hook = await whapi.ensureWhapiInboxWebhook(whapiResponse.token);
        if (!hook.ok) {
          console.warn("Could not register the live message webhook for new channel:", whapiResponse.id);
        }
      } catch (webhookError: any) {
        console.warn("Webhook setup failed:", webhookError?.message || webhookError);
      }

      // Store channel with all WHAPI response data
      // Status is PENDING until extended/activated with days
      const channel = await storage.createChannel({
        userId: effectiveUserId,
        label,
        phone: whapiResponse.phone || phone, // Use WHAPI-confirmed phone
        status: "PENDING", // Always create as PENDING - activation requires days via /extend endpoint
        authStatus: "PENDING", // User must scan QR code to authorize
        whapiChannelId: whapiResponse.id,
        whapiChannelToken: whapiResponse.token, // Token already includes "Bearer " prefix
        whapiStatus: whapiResponse.status, // WHAPI channel status from API
        stopped: whapiResponse.stopped || false,
        creationTS: whapiResponse.creationTS ? new Date(whapiResponse.creationTS) : new Date(),
        activeTill: whapiResponse.activeTill ? new Date(whapiResponse.activeTill) : null,
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "CREATE",
        meta: { 
          entity: "channel",
          entityId: channel.id,
          label, 
          phone, 
          whapiChannelId: whapiResponse.id,
          whapiStatus: whapiResponse.status
        },
      });

      res.json(channel);
    } catch (error: any) {
      console.error("Create channel error:", error);
      res.status(500).json({ error: "Failed to create channel" });
    }
  });

  // ============================================================================
  // WHATSAPP COEXISTENCE CONNECT (WAIA Connect hosted onboarding)
  // ============================================================================
  // Step 1 — create the channel + onboarding link, return the hosted signup URL.
  // The result arrives on POST /webhooks/waia (connection.created), so no
  // browser callback endpoint is required.
  app.post("/api/channels/connect/waia", requireAuth, requireOwner, requireFeature("coexistence"), async (req: AuthRequest, res: Response) => {
    try {
      const { label, phone } = (req.body || {}) as { label?: string; phone?: string };
      if (!label || !phone) {
        return res.status(400).json({ error: "label and phone are required" });
      }

      const effectiveUserId = getEffectiveUserId(req);

      // Enforce the plan's channel limit, same as POST /api/channels.
      const subscription = await storage.getActiveSubscriptionForUser(effectiveUserId);
      if (!subscription) {
        return res.status(400).json({ error: "No active subscription. Please subscribe to a plan." });
      }
      const plan = await storage.getPlan(subscription.planId);
      const existingChannels = await storage.getChannelsForUser(effectiveUserId);
      if (plan && !planAllowsProvider(plan, "waia")) {
        return res.status(403).json({
          error: channelTypeUpgradeMessage("waia"),
          code: "PLAN_CHANNEL_TYPE_NOT_ALLOWED",
        });
      }
      if (plan && existingChannels.length >= plan.channelsLimit) {
        return res.status(403).json({ error: "Channel limit reached for your plan" });
      }

      const cfg = await waia.getWaiaConfig();
      if (!cfg.apiKey) {
        return res.status(500).json({ error: "Connection service is not configured (missing API key)" });
      }

      // Create the channel row first so it has a stable id for externalId.
      const channel = await storage.createChannel({
        userId: effectiveUserId,
        label,
        phone,
        provider: "waia",
        status: "PENDING",
        authStatus: "PENDING",
        waiaStatus: "CONNECTING",
      });

      const appOrigin = process.env.APP_ORIGIN || "https://wt.omniplus-bh.com";
      const externalId = `ch_${channel.id}`;

      let link: any;
      try {
        link = await waia.createOnboardingLink(cfg, {
          label,
          externalId,
          intro: "minimal",
          // Product decision: ask the customer to share up to 6 months of chats.
          historyDelivery: true,
          // We don't know whether the number was on another API provider, so
          // answer "unknown" to skip that question (no migration checklist).
          previousProvider: "unknown",
          // Failure help screen disabled — no "step-by-step guide" link on the page.
          signupHelp: "off",
          returnOrigin: appOrigin,
          expiresIn: 3600,
        });
      } catch (err: any) {
        await storage.deleteChannel(channel.id).catch(() => undefined);
        console.error("WAIA onboarding link error:", err.message);
        if (err.status === 409) {
          return res.status(409).json({
            error: "This number is already linked to another connection. Please contact support.",
          });
        }
        return res.status(502).json({ error: "Failed to start connection" });
      }

      if (!link?.url) {
        await storage.deleteChannel(channel.id).catch(() => undefined);
        return res.status(502).json({ error: "Failed to start connection" });
      }

      await storage.updateChannel(channel.id, {
        waiaOnboardingLinkId: link.publicId ?? null,
      });

      res.json({ authUrl: link.url, channelId: channel.id });
    } catch (error: any) {
      console.error("WAIA connect error:", error);
      res.status(500).json({ error: "Failed to start connection" });
    }
  });

  // Refresh a Coexistence (WAIA) channel's connection status from WAIA.
  // Fallback for when the connection.created webhook was missed/disabled: pull
  // the live connection and sync the channel.
  app.post("/api/channels/:id/refresh-waia", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const channelId = parseInt(req.params.id);
      const channel = await storage.getChannel(channelId);
      const effectiveUserId = getEffectiveUserId(req);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Channel not found" });
      }
      if (channel.provider !== "waia") {
        return res.status(400).json({ error: "Not a Coexistence channel" });
      }

      const cfg = await waia.getWaiaConfig();
      if (!cfg.apiKey) {
        return res.status(500).json({ error: "Connection service is not configured" });
      }

      const externalId = `ch_${channel.id}`;
      let conn: any = null;
      if (channel.waiaConnectionId) {
        const detail = await waia.getConnection(cfg, channel.waiaConnectionId);
        conn = detail?.connection ?? detail ?? null;
      }
      if (!conn) {
        const list = await waia.listConnections(cfg);
        conn = list.find((c) => c.externalId === externalId) ?? null;
      }

      if (!conn) {
        return res.json({ channel, connected: false });
      }

      const metaStatus = String(conn.metaStatus || "").toLowerCase();
      const isConnected = metaStatus === "connected";
      const displayPhone = conn.displayPhone ?? channel.waiaDisplayPhone ?? null;
      const phoneNumberId = conn.phoneNumberId ?? channel.waiaPhoneNumberId ?? null;

      await storage.updateChannel(channel.id, {
        waiaConnectionId: conn.id ?? channel.waiaConnectionId,
        waiaPhoneNumberId: phoneNumberId,
        waiaDisplayPhone: displayPhone,
        waiaStatus: isConnected ? "CONNECTED" : metaStatus ? metaStatus.toUpperCase() : channel.waiaStatus,
        waiaConnectedAt: channel.waiaConnectedAt ?? new Date(),
        phone: conn.phoneNumber || displayPhone || channel.phone,
        authStatus: isConnected ? "AUTHORIZED" : "PENDING",
      });

      const updated = await storage.getChannel(channel.id);
      console.log(`[WAIA] refresh channel=${channel.id} conn=${conn.id} connected=${isConnected}`);
      res.json({ channel: updated, connected: isConnected });
    } catch (error: any) {
      console.error("WAIA refresh error:", error);
      // Keep a billing/trial failure on the channel so the admin drawer can show
      // the real reason; the response itself stays generic for end users.
      const channelId = parseInt(req.params.id);
      const fetchedChannel = Number.isFinite(channelId) ? await storage.getChannel(channelId) : null;
      await persistAndSanitizeWaiaError(fetchedChannel, waia.friendlyError(error));
      res.status(500).json({ error: "Failed to refresh connection status" });
    }
  });

  // Meta health of a Coexistence channel: quality, messaging limit,
  // verification, display-name status and the Meta Business Manager links.
  // `?refresh=true` also asks WAIA to re-read from Meta (once per 10 min).
  app.get("/api/channels/:id/health", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const channelId = parseInt(req.params.id);
      const effectiveUserId = getEffectiveUserId(req);
      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Channel not found" });
      }
      if (channel.provider !== "waia") {
        return res.status(400).json({ error: "Meta status is only available for Coexistence channels." });
      }
      if (!channel.waiaConnectionId) {
        return res.status(400).json({ error: "Channel is not connected yet. Finish the Meta signup first." });
      }

      const cfg = await waia.getWaiaConfig();
      if (!cfg.apiKey) {
        return res.status(500).json({ error: "Connection service is not configured" });
      }

      const connId = channel.waiaConnectionId;
      let sendingStatus: any = null;
      let refreshed: boolean | null = null;
      let nextRefreshAt: string | null = null;
      let rateLimited = false;
      let retryAfterSeconds: number | null = null;

      if (String(req.query.refresh) === "true") {
        try {
          const r = await waia.refreshSendingStatus(cfg, connId);
          refreshed = !!r?.refreshed;
          nextRefreshAt = r?.nextRefreshAt ?? null;
          sendingStatus = r?.sendingStatus ?? null;
        } catch (err: any) {
          if (err?.status === 429) {
            rateLimited = true;
            const details = err?.data?.error?.details ?? err?.data?.details ?? {};
            retryAfterSeconds = details?.retryAfterSeconds ?? err?.data?.retryAfterSeconds ?? null;
          } else {
            console.error("[WAIA] sending-status refresh failed:", err?.message);
          }
        }
      }

      if (!sendingStatus) {
        const s = await waia.getSendingStatus(cfg, connId);
        sendingStatus = s?.sendingStatus ?? s;
      }

      let connection: any = null;
      try {
        const detail = await waia.getConnection(cfg, connId);
        connection = detail?.connection ?? detail ?? null;
      } catch (err: any) {
        console.error("[WAIA] connection detail for health failed:", err?.message);
      }

      const health = waia.buildMetaHealth(sendingStatus, connection);
      // A blocked channel can carry the provider's billing/trial text inside
      // `canSendReason`. Persist it for admins and neutralize it before it
      // reaches the UI. (`lastSendError` / `payment.recentRejection` are
      // structured objects, not raw text, so they need no sanitizing.)
      const billingReason =
        typeof health.canSendReason === "string" && isWaiaBillingError(health.canSendReason)
          ? health.canSendReason
          : null;
      if (billingReason) {
        await storage.updateChannel(channel.id, { lastError: billingReason });
      }
      health.canSendReason = publicProviderErrorText(health.canSendReason);
      res.json({
        health,
        refreshed,
        nextRefreshAt,
        rateLimited,
        retryAfterSeconds,
        billingBlocked: !!billingReason,
      });
    } catch (error: any) {
      console.error("Get channel health error:", error);
      const status = error?.status === 404 ? 404 : 502;
      // Never leak the raw upstream text (which can carry the provider's billing
      // URL) to the card; persist it for admins and return the neutral message.
      const channelId = parseInt(req.params.id);
      const fetchedChannel = Number.isFinite(channelId) ? await storage.getChannel(channelId) : null;
      const safe = await persistAndSanitizeWaiaError(fetchedChannel, waia.friendlyError(error));
      res.status(status).json({ error: safe ?? "Failed to load connection status" });
    }
  });

  // Force Meta to re-read the number's health. Same upstream call the health
  // endpoint makes with `?refresh=true`, exposed separately so the card can show
  // a "requested" confirmation. Meta allows one read per number every 10 min.
  app.post("/api/channels/:id/refresh-waia-health", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const channelId = parseInt(req.params.id);
      const effectiveUserId = getEffectiveUserId(req);

      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Channel not found" });
      }
      if (channel.provider !== "waia") {
        return res.status(400).json({ error: "Status sync is only available for Coexistence channels." });
      }
      if (!channel.waiaConnectionId) {
        return res.status(400).json({ error: "Channel is not connected yet. Finish the Meta signup first." });
      }

      const cfg = await waia.getWaiaConfig();
      if (!cfg.apiKey) {
        return res.status(500).json({ error: "Connection service is not configured" });
      }

      try {
        const result = await waia.refreshSendingStatus(cfg, channel.waiaConnectionId);
        return res.json({
          ok: true,
          refreshed: !!result?.refreshed,
          nextRefreshAt: result?.nextRefreshAt ?? null,
        });
      } catch (err: any) {
        if (err?.status === 429) {
          const details = err?.data?.error?.details ?? err?.data?.details ?? {};
          const retryAfterSeconds = details?.retryAfterSeconds ?? err?.data?.retryAfterSeconds ?? null;
          return res.status(429).json({
            error: retryAfterSeconds
              ? `A status sync was already requested. Try again in ${retryAfterSeconds}s.`
              : "A status sync was already requested recently. Try again in a few minutes.",
            code: "RATE_LIMITED",
            retryAfterSeconds,
          });
        }
        console.error("[WAIA] force health sync failed:", err?.message);
        const safe = await persistAndSanitizeWaiaError(channel, waia.friendlyError(err));
        return res.status(502).json({ error: safe ?? "Failed to request a status sync" });
      }
    } catch (error: any) {
      console.error("Force refresh channel health error:", error);
      res.status(500).json({ error: "Failed to request a status sync" });
    }
  });

  // ============================================================================
  // WAIA (Meta) TEMPLATES
  // ============================================================================

  // Submit a template to WAIA for approval.
  app.post("/api/waia/templates", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const {
        channelId,
        name,
        language,
        category,
        headerText,
        body,
        bodyExamples,
        footerText,
        buttons,
      } = (req.body || {}) as {
        channelId?: number;
        name?: string;
        language?: string;
        category?: string;
        headerText?: string;
        body?: string;
        bodyExamples?: string[];
        footerText?: string;
        buttons?: Array<{ type?: string; text?: string; url?: string; phoneNumber?: string; example?: string }>;
      };

      if (!channelId || !name || !body) {
        return res.status(400).json({ error: "channelId, name and body are required" });
      }

      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Channel not found" });
      }
      if (channel.provider !== "waia") {
        return res.status(400).json({ error: "Meta templates require a Coexistence channel" });
      }
      if (!channel.waiaConnectionId) {
        return res.status(400).json({ error: "Channel is not connected yet" });
      }

      const cfg = await waia.getWaiaConfig();
      if (!cfg.apiKey) {
        return res.status(500).json({ error: "Connection service is not configured" });
      }

      const lang = language || "en";
      const cat = category === "MARKETING" ? "MARKETING" : "UTILITY";

      const waiaInput: waia.WaiaTemplateInput = {
        connectionId: channel.waiaConnectionId,
        name,
        language: lang,
        category: cat,
        header: headerText ? { format: "TEXT", text: headerText } : null,
        body: { text: body, examples: bodyExamples?.length ? bodyExamples : undefined },
        footer: footerText ? { text: footerText } : null,
        buttons: (buttons || []).map((b) => ({
          type: (b.type === "URL" ? "URL" : b.type === "PHONE_NUMBER" ? "PHONE_NUMBER" : "QUICK_REPLY") as any,
          ...(b.text ? { text: b.text } : {}),
          ...(b.url ? { url: b.url } : {}),
          ...(b.phoneNumber ? { phoneNumber: b.phoneNumber } : {}),
        })),
      };

      let created: any;
      try {
        created = await waia.createTemplate(cfg, waiaInput);
      } catch (err: any) {
        console.error("WAIA create template error:", err.message, err.data);
        const fieldErrors = waia.extractFieldErrors(err);
        const message = fieldErrors.length ? fieldErrors.join(" · ") : waia.friendlyError(err);
        return res.status(400).json({
          error: message,
          code: err.code,
          providerMessage: err.message || null,
          fieldErrors,
          details: err.data,
        });
      }

      const tpl = created?.template ?? created;
      const record = await storage.createWaiaTemplate({
        userId: effectiveUserId,
        channelId,
        connectionId: channel.waiaConnectionId,
        name,
        language: lang,
        category: cat,
        header: headerText ? { format: "TEXT", text: headerText } : null,
        body,
        bodyExamples: bodyExamples || [],
        footer: footerText || null,
        buttons: buttons || [],
        waiaTemplateId: tpl?.id ?? null,
        status: tpl?.status ?? "PENDING",
        rejectionReason: waia.templateRejectionReason(tpl),
      });

      res.status(201).json({ template: record });
    } catch (error: any) {
      console.error("Create WAIA template error:", error);
      res.status(500).json({ error: "Failed to create template" });
    }
  });

  // List the user's WAIA templates (optionally filtered by channel).
  app.get("/api/waia/templates", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const channelId = req.query.channelId ? parseInt(String(req.query.channelId)) : undefined;
      const templates = await storage.getWaiaTemplatesForUser(effectiveUserId, channelId);
      res.json({ templates });
    } catch (error: any) {
      console.error("List WAIA templates error:", error);
      res.status(500).json({ error: "Failed to list templates" });
    }
  });

  // Pull the latest approval status for one template from WAIA.
  app.post("/api/waia/templates/:id/sync", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const id = parseInt(req.params.id);
      const template = await storage.getWaiaTemplate(id);
      if (!template || template.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Template not found" });
      }
      if (!template.waiaTemplateId) {
        return res.status(400).json({ error: "Template has not been submitted yet" });
      }

      const cfg = await waia.getWaiaConfig();
      if (!cfg.apiKey) {
        return res.status(500).json({ error: "Connection service is not configured" });
      }

      const fetched = await waia.getTemplate(cfg, template.waiaTemplateId);
      const t = fetched?.template ?? fetched;
      await storage.updateWaiaTemplate(id, {
        status: t?.status ?? template.status,
        rejectionReason: waia.templateRejectionReason(t),
      });

      res.json({ template: await storage.getWaiaTemplate(id) });
    } catch (error: any) {
      console.error("Sync WAIA template error:", error);
      res.status(500).json({ error: "Failed to sync template status" });
    }
  });

  // Delete a WAIA template record.
  app.delete("/api/waia/templates/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const id = parseInt(req.params.id);
      const template = await storage.getWaiaTemplate(id);
      if (!template || template.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Template not found" });
      }
      await storage.deleteWaiaTemplate(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete WAIA template error:", error);
      res.status(500).json({ error: "Failed to delete template" });
    }
  });

  // Get QR code for channel authentication
  app.get("/api/channels/:id/qr", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const channelId = parseInt(req.params.id);
      const channel = await storage.getChannel(channelId);

      // Use effective user ID for impersonation support
      const effectiveUserId = getEffectiveUserId(req);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Channel not found" });
      }

      // Check if channel is expired
      if (channel.expiresAt && new Date(channel.expiresAt) <= new Date()
        && !isSubscriptionExempt(req.impersonatedUser?.email ?? req.user?.email)) {
        return res.status(400).json({ 
          error: "Channel has expired. Please extend the channel before scanning QR code." 
        });
      }

      // Check if channel is ACTIVE
      if (channel.status !== "ACTIVE") {
        return res.status(400).json({ 
          error: "Channel must be ACTIVE. Please extend the channel first." 
        });
      }

      if (!channel.whapiChannelToken) {
        return res.status(400).json({ error: "Channel token not available. Please contact support." });
      }

      // Fetch QR code from WHAPI using channel token
      try {
        const qrData = await whapi.getChannelQRCode(channel.whapiChannelToken);
        res.json(qrData);
      } catch (whapiError: any) {
        console.error("Failed to fetch QR code from WHAPI:", whapiError.message);
        // Return the actual error message for accurate troubleshooting
        res.status(500).json({ error: whapiError.message || "Failed to fetch QR code" });
      }
    } catch (error: any) {
      console.error("Get QR code error:", error);
      res.status(500).json({ error: "Failed to get QR code" });
    }
  });

  // Mark channel as authorized after QR scan
  app.patch("/api/channels/:id/authorize", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const channelId = parseInt(req.params.id);
      const channel = await storage.getChannel(channelId);

      // Use effective user ID for impersonation support
      const effectiveUserId = getEffectiveUserId(req);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Channel not found" });
      }

      // Check if channel is expired
      if (channel.expiresAt && new Date(channel.expiresAt) <= new Date()
        && !isSubscriptionExempt(req.impersonatedUser?.email ?? req.user?.email)) {
        return res.status(400).json({ 
          error: "Channel has expired. Please add days to your account before authorizing." 
        });
      }

      // Check if channel is ACTIVE
      if (channel.status !== "ACTIVE") {
        return res.status(400).json({ 
          error: "Channel must be ACTIVE to authorize. Please extend the channel first." 
        });
      }

      // Fetch real channel status from WHAPI Gate API
      let whapiStatusData: any = null;
      if (channel.whapiChannelId && channel.whapiChannelToken) {
        try {
          whapiStatusData = await whapi.getChannelStatus(channel.whapiChannelId, channel.whapiChannelToken);
          console.log("WHAPI channel status:", whapiStatusData);
        } catch (statusError: any) {
          console.error("Failed to fetch WHAPI status:", statusError.message);
          // Continue even if status fetch fails
        }
      }

      // Update channel auth status to AUTHORIZED and save WHAPI status
      const updatedChannel = await storage.updateChannel(channelId, {
        authStatus: "AUTHORIZED",
        stopped: false,
        whapiStatus: whapiStatusData?.status || channel.whapiStatus || "unknown",
      });

      // A QR (re)authorization can clear the channel's hooks. Re-register the
      // inbox receiver now so live messages flow without waiting for the next
      // background sync cycle.
      if (updatedChannel?.whapiChannelToken) {
        try {
          const hook = await whapi.ensureWhapiInboxWebhook(updatedChannel.whapiChannelToken);
          if (!hook.ok) {
            console.warn("Could not register the live message webhook for channel:", channelId);
          }
        } catch (webhookError: any) {
          console.warn("Webhook setup failed:", webhookError?.message || webhookError);
        }
      }

      // Update user status to "active" if they have any active channels
      const user = await storage.getUser(req.userId!);
      const userChannels = await storage.getChannelsForUser(req.userId!);
      const hasActiveChannels = userChannels.some(c => c.status === "ACTIVE");
      if (hasActiveChannels && user && user.status === "expired") {
        await storage.updateUser(req.userId!, { status: "active" });
        console.log(`Updated user ${user.email} status from expired to active after channel authorization`);
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE",
        meta: {
          entity: "channel",
          entityId: channelId,
          field: "authStatus",
          newValue: "AUTHORIZED",
          whapiStatus: whapiStatusData?.status || "unknown",
          userStatusUpdated: hasActiveChannels && user && user.status === "expired",
        },
      });

      res.json(updatedChannel);
    } catch (error: any) {
      console.error("Authorize channel error:", error);
      res.status(500).json({ error: "Failed to authorize channel" });
    }
  });

  // Logout channel from WhatsApp
  app.post("/api/channels/:id/logout", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const channelId = parseInt(req.params.id);
      const channel = await storage.getChannel(channelId);

      // Use effective user ID for impersonation support
      const effectiveUserId = getEffectiveUserId(req);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Channel not found" });
      }

      if (!channel.whapiChannelToken) {
        return res.status(400).json({ error: "Channel token not found" });
      }

      // Call WHAPI logout API
      try {
        await whapi.logoutChannel(channel.whapiChannelToken);
      } catch (whapiError: any) {
        console.error("WHAPI logout error:", whapiError.message);
        // Continue even if WHAPI logout fails (channel might already be logged out)
      }

      // Update channel auth status back to PENDING
      const updatedChannel = await storage.updateChannel(channelId, {
        authStatus: "PENDING",
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE",
        meta: {
          entity: "channel",
          entityId: channelId,
          field: "authStatus",
          oldValue: "AUTHORIZED",
          newValue: "PENDING",
        },
      });

      res.json(updatedChannel);
    } catch (error: any) {
      console.error("Logout channel error:", error);
      res.status(500).json({ error: "Failed to logout channel" });
    }
  });

  // Enable/disable full-history caching for a channel. `full_history` is a
  // channel setting, not a per-request flag: on an already-authorized channel
  // it takes effect after reconnecting (logout + QR scan), which is what lets
  // WhatsApp backfill messages older than the link date.
  app.post(
    "/api/channels/:id/full-history",
    requireAuth,
    requireOwner,
    async (req: AuthRequest, res: Response) => {
      try {
        const channelId = parseInt(req.params.id, 10);
        const channel = await storage.getChannel(channelId);
        if (!channel || channel.userId !== getEffectiveUserId(req)) {
          return res.status(404).json({ error: "Channel not found" });
        }
        if (channel.provider !== "whapi" || !channel.whapiChannelToken) {
          return res
            .status(400)
            .json({ error: "This setting is only available for connected channels." });
        }

        const enabled = req.body?.enabled !== false;
        const result = await whapi.setWhapiFullHistory(channel.whapiChannelToken, enabled);
        if (!result.ok) {
          return res
            .status(502)
            .json({ error: "Could not update history settings. Please try again." });
        }

        await storage.createAuditLog({
          actorUserId: req.userId!,
          action: "UPDATE",
          meta: {
            entity: "channel",
            entityId: channelId,
            field: "full_history",
            newValue: enabled,
          },
        });

        res.json({
          success: true,
          fullHistory: result.fullHistory ?? enabled,
          reconnectRequired: channel.authStatus === "AUTHORIZED",
        });
      } catch (error: any) {
        console.error("Full history setting error:", error);
        res.status(500).json({ error: "Could not update history settings. Please try again." });
      }
    }
  );

  // Extend channel (add days to activate/renew)
  app.post("/api/channels/:id/extend", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const channelId = parseInt(req.params.id);
      const channel = await storage.getChannel(channelId);

      // Use effective user ID for impersonation support
      const effectiveUserId = getEffectiveUserId(req);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Channel not found" });
      }

      // Coexistence (WAIA) channels have no WHAPI channel id — the "extend"
      // here is purely local (deduct balance + mark ACTIVE). WHAPI channels
      // extend via the WHAPI Partner API.
      const isWaia = channel.provider === "waia";
      if (!isWaia && !channel.whapiChannelId) {
        return res.status(400).json({ error: "Channel is not connected." });
      }

      const { days, comment } = req.body;
      if (!days || days <= 0) {
        return res.status(400).json({ error: "Invalid days value" });
      }

      // Check if user has sufficient days balance
      const user = await storage.getUser(req.userId!);
      if (!user || user.daysBalance < days) {
        return res.status(403).json({ error: "Insufficient days balance" });
      }

      // Extend channel via WHAPI Partner API
      if (!isWaia) {
        try {
          await whapi.extendWhapiChannel(
            channel.whapiChannelId!, 
            days, 
            comment || `Extension for ${user.email}`
          );
        } catch (whapiError: any) {
          console.error("Failed to extend WHAPI channel:", whapiError.message);
          return res.status(500).json({ 
            error: "Failed to extend channel", 
            details: whapiError.message 
          });
        }
      }

      // Deduct days from user balance
      await storage.updateUser(req.userId!, {
        daysBalance: user.daysBalance - days
      });

      // Update channel status to active
      const updated = await storage.updateChannel(channelId, { status: "ACTIVE" });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "EXTEND",
        meta: {
          entity: "channel",
          entityId: channelId,
          days,
          daysRemaining: user.daysBalance - days
        },
      });

      res.json({ 
        success: true, 
        channel: updated, 
        daysRemaining: user.daysBalance - days 
      });
    } catch (error: any) {
      console.error("Extend channel error:", error);
      res.status(500).json({ error: "Failed to extend channel" });
    }
  });

  // Delete channel
  app.delete("/api/channels/:id", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const channelId = parseInt(req.params.id);
      const channel = await storage.getChannel(channelId);

      // Use effective user ID for impersonation support
      const effectiveUserId = getEffectiveUserId(req);
      console.log(`[DELETE /api/channels/${channelId}] userId=${req.userId}, impersonatedId=${req.impersonatedUser?.id}, effectiveUserId=${effectiveUserId}, channel.userId=${channel?.userId}`);
      
      if (!channel || channel.userId !== effectiveUserId) {
        console.log(`[DELETE /api/channels/${channelId}] Channel not found or ownership mismatch`);
        return res.status(404).json({ error: "Channel not found" });
      }

      // Calculate remaining days (best-effort local calculation)
      let remainingDays = 0;
      if (channel.expiresAt) {
        const now = new Date();
        const expiresAt = new Date(channel.expiresAt);
        const msRemaining = expiresAt.getTime() - now.getTime();
        const daysRemaining = msRemaining / (24 * 60 * 60 * 1000);
        remainingDays = Math.max(0, Math.floor(daysRemaining));
      }

      // Delete from WHAPI (unused days automatically returned to partner balance)
      if (channel.whapiChannelId) {
        try {
          await whapi.deleteWhapiChannel(channel.whapiChannelId);
          console.log(`WHAPI channel deleted successfully. ${remainingDays} unused days to be refunded.`);
        } catch (whapiError: any) {
          console.error("Failed to delete WHAPI channel:", whapiError.message);
          // Continue with local deletion even if WHAPI fails
        }
      }

      // Disconnect the number at the Coexistence provider, otherwise it stays
      // attached to our account and cannot be onboarded again.
      if (channel.provider === "waia" && channel.waiaConnectionId) {
        try {
          const cfg = await waia.getWaiaConfig();
          if (cfg.apiKey) {
            await waia.disconnectConnection(cfg, channel.waiaConnectionId);
            console.log(`Coexistence connection ${channel.waiaConnectionId} disconnected`);
          }
        } catch (waiaError: any) {
          console.error("Failed to disconnect Coexistence connection:", waiaError.message);
          // Continue with local deletion even if the provider call fails
        }
      }

      // Add remaining days back to main balance
      if (remainingDays > 0) {
        await storage.updateMainDaysBalance(remainingDays);
        
        // Log refund transaction
        await storage.createBalanceTransaction({
          type: "refund",
          days: remainingDays,
          channelId,
          userId: channel.userId,
          note: `WHAPI delete successful - ${remainingDays} unused days returned`,
        });
      }

      await storage.deleteChannel(channelId);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "DELETE",
        meta: {
          entity: "channel",
          entityId: channelId,
          label: channel.label,
          refundedDays: remainingDays
        },
      });

      res.json({ 
        success: true, 
        message: remainingDays > 0 
          ? `Channel deleted successfully. ${remainingDays} unused days refunded to main balance.`
          : "Channel deleted successfully.",
        refundedDays: remainingDays
      });
    } catch (error: any) {
      console.error("Delete channel error:", error);
      res.status(500).json({ error: "Failed to delete channel" });
    }
  });

  // Get Safety Meter metrics for a channel
  app.get("/api/channels/:id/safety-meter", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const channelId = parseInt(req.params.id);

      // Get channel - use effective user ID for impersonation support
      const effectiveUserId = getEffectiveUserId(req);
      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Channel not found" });
      }

      // Check if user has access to Safety Meter feature
      // safetyMeterAllowed on user is an admin override - if enabled, skip plan check
      const safetyUser = await storage.getUser(effectiveUserId);
      let hasSafetyMeterAccess = safetyUser?.safetyMeterAllowed === true;

      if (!hasSafetyMeterAccess) {
        const subscription = await storage.getActiveSubscriptionForUser(req.userId!);
        if (subscription) {
          const plan = await storage.getPlan(subscription.planId);
          if (plan) {
            hasSafetyMeterAccess = (plan as any).safetyMeterEnabled === true;
          }
        }
      }

      if (!hasSafetyMeterAccess) {
        return res.status(403).json({ 
          error: "Safety Meter feature not available",
          message: "This feature is not included in your current plan. Please upgrade to access Safety Meter."
        });
      }

      // Check if channel has a valid token
      if (!channel.whapiChannelToken) {
        return res.status(400).json({ 
          error: "Channel token not found",
          message: "Channel must be authorized before checking Safety Meter."
        });
      }

      // Fetch safety metrics from WHAPI Tools API
      const whapiResponse = await fetch("https://tools.whapi.cloud/services/riskOfBlocking", {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${channel.whapiChannelToken}`,
          "Content-Type": "application/json",
        },
      });

      if (!whapiResponse.ok) {
        const errorText = await whapiResponse.text();
        console.error("[Safety Meter] WHAPI API error:", errorText);
        return res.status(whapiResponse.status).json({ 
          error: "Failed to fetch safety metrics",
          message: "Could not retrieve safety metrics from the server. Please try again later."
        });
      }

      const safetyData = await whapiResponse.json();
      console.log("[Safety Meter] WHAPI raw response:", JSON.stringify(safetyData, null, 2));
      res.json(safetyData);
    } catch (error: any) {
      console.error("Get safety meter error:", error);
      res.status(500).json({ error: "Failed to fetch safety metrics" });
    }
  });

  // Refresh/recalculate Safety Meter metrics for a channel
  app.post("/api/channels/:id/safety-meter/refresh", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const channelId = parseInt(req.params.id);

      // Get channel - use effective user ID for impersonation support
      const effectiveUserId = getEffectiveUserId(req);
      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Channel not found" });
      }

      // Check if user has access to Safety Meter feature
      // safetyMeterAllowed on user is an admin override - if enabled, skip plan check
      const safetyUser2 = await storage.getUser(effectiveUserId);
      let hasSafetyMeterAccess = safetyUser2?.safetyMeterAllowed === true;

      if (!hasSafetyMeterAccess) {
        const subscription = await storage.getActiveSubscriptionForUser(req.userId!);
        if (subscription) {
          const plan = await storage.getPlan(subscription.planId);
          if (plan) {
            hasSafetyMeterAccess = (plan as any).safetyMeterEnabled === true;
          }
        }
      }

      if (!hasSafetyMeterAccess) {
        return res.status(403).json({ 
          error: "Safety Meter feature not available",
          message: "This feature is not included in your current plan. Please upgrade to access Safety Meter."
        });
      }

      // Check if channel has a valid token
      if (!channel.whapiChannelToken) {
        return res.status(400).json({ 
          error: "Channel token not found",
          message: "Channel must be authorized before checking Safety Meter."
        });
      }

      // Recalculate safety metrics via WHAPI Tools API
      const whapiResponse = await fetch("https://tools.whapi.cloud/services/riskOfBlocking", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${channel.whapiChannelToken}`,
          "Content-Type": "application/json",
        },
      });

      if (!whapiResponse.ok) {
        const errorText = await whapiResponse.text();
        console.error("[Safety Meter] WHAPI API refresh error:", errorText);
        
        // Check if it's a rate limit error (already refreshed today)
        if (whapiResponse.status === 429 || errorText.includes("once a day")) {
          return res.status(429).json({ 
            error: "Rate limit exceeded",
            message: "Safety metrics can only be refreshed once per day. Please try again tomorrow."
          });
        }

        return res.status(whapiResponse.status).json({ 
          error: "Failed to refresh safety metrics",
          message: "Could not refresh safety metrics. Please try again later."
        });
      }

      const safetyData = await whapiResponse.json();
      console.log("[Safety Meter Refresh] WHAPI raw response:", JSON.stringify(safetyData, null, 2));
      
      // Log the refresh action
      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "SAFETY_METER_REFRESH",
        meta: {
          channelId,
          channelLabel: channel.label,
          metrics: safetyData,
        },
      });

      res.json(safetyData);
    } catch (error: any) {
      console.error("Refresh safety meter error:", error);
      res.status(500).json({ error: "Failed to refresh safety metrics" });
    }
  });

  // ============================================================================
  // MESSAGING
  // ============================================================================

  // Send single message
  app.post("/api/messages/send", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { channelId, to, header, body, footer, buttons, messageType, mediaUrl } = req.body;

      // Channel + recipient are always required. `body` is validated later: a
      // Coexistence (WAIA) channel sends an approved template instead of free
      // text, so it never has a body.
      if (!channelId || !to) {
        return res.status(400).json({ error: "Missing required fields: channelId, to" });
      }

      // Verify channel belongs to user and is active - use effective user ID for impersonation support
      const effectiveUserId = getEffectiveUserId(req);
      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Channel not found" });
      }

      if (channel.status !== "ACTIVE" || channel.authStatus !== "AUTHORIZED") {
        return res.status(400).json({ error: "Channel must be active and authorized" });
      }

      // Check if channel is expired
      if (channel.expiresAt && new Date(channel.expiresAt) <= new Date()
        && !isSubscriptionExempt(req.impersonatedUser?.email ?? req.user?.email)) {
        return res.status(400).json({ 
          error: "Channel has expired. Please extend the channel before sending messages." 
        });
      }

      // --- Coexistence (WAIA) template send ---
      if (channel.provider === "waia") {
        const { templateId, templateParams } = req.body as { templateId?: number; templateParams?: string[] };
        if (!templateId) {
          return res.status(400).json({ error: "Select an approved Meta template to send from this Coexistence channel." });
        }
        if (!channel.waiaConnectionId) {
          return res.status(400).json({ error: "Channel is not connected yet. Try refreshing its status from the Channels page." });
        }

        // WAIA expects the recipient as digits only (no "+", spaces or dashes).
        const waiaTo = String(to).replace(/\D/g, "");
        if (!waiaTo) {
          return res.status(400).json({ error: "Enter a valid recipient phone number." });
        }

        const template = await storage.getWaiaTemplate(templateId);
        if (!template || template.userId !== effectiveUserId || template.channelId !== channelId) {
          return res.status(404).json({ error: "Template not found" });
        }
        if (template.status !== "APPROVED") {
          return res.status(400).json({ error: "This template is not approved yet. Check its status on the Meta Templates page." });
        }

        const params = Array.isArray(templateParams) ? templateParams.map(String) : [];
        const requiredVars = (template.body.match(/\{\{\d+\}\}/g) || []).length;
        if (requiredVars > 0 && params.length < requiredVars) {
          return res.status(400).json({
            error: `This template has ${requiredVars} variable(s); provide a value for each.`,
          });
        }

        // Subscription + plan limit (same as the WHAPI path).
        const waiaSubscription = await storage.getActiveSubscriptionForUser(req.userId!);
        if (!waiaSubscription) {
          return res.status(400).json({ error: "No active subscription. Please subscribe to a plan." });
        }
        const waiaPlan = await storage.getPlan(waiaSubscription.planId);
        if (!waiaPlan) {
          return res.status(500).json({ error: "Plan not found" });
        }
        if (waiaPlan.dailyMessagesLimit !== -1) {
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          const todaysJobs = await storage.getJobsForUser(req.userId!);
          const todaysSingleMessages = todaysJobs
            .filter((job) => new Date(job.createdAt) >= today && job.type === "SINGLE")
            .reduce((sum, job) => sum + job.total, 0);
          if (todaysSingleMessages >= waiaPlan.dailyMessagesLimit) {
            return res.status(400).json({
              error: `Daily single message limit reached (${waiaPlan.dailyMessagesLimit}). Upgrade plan to send more.`,
              limitReached: true,
            });
          }
        }

        const waiaJob = await storage.createJob({
          userId: req.userId!,
          channelId,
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
        const waiaPayload = buildWaiaTemplatePayload({
          to: waiaTo,
          name: template.name,
          language: template.language,
          params,
        });

        const waiaMessage = await storage.createMessage({
          jobId: waiaJob.id,
          to: waiaTo,
          body: renderTemplateBody(template.body, params),
          buttons: [],
          status: "PENDING",
          messageType: "template",
          mediaUrl: null,
          waiaTemplateId: template.id,
          waiaTemplateParams: params,
          payload: waiaPayload,
        });

        try {
          const cfg = await waia.getWaiaConfig();
          const result = await waia.sendMessage(cfg, {
            connectionId: channel.waiaConnectionId,
            to: waiaTo,
            type: "template",
            template: waiaPayload.template,
          });

          const providerMessageId = result?.id || result?.message?.id || result?.messages?.[0]?.id || null;

          // WAIA answers 202 with `status: "held"` for a terminal marketing hold
          // (131049/131050/quota). A held message is never sent, so reflect that
          // instead of showing "SENT".
          if (String(result?.status || "").toLowerCase() === "held") {
            const heldReason = `Message held by the provider${result.reason ? ` (${result.reason})` : ""}${
              result.heldUntil ? ` until ${result.heldUntil}` : ""
            } — it was not sent.`;
            await storage.updateMessage(waiaMessage.id, {
              providerMessageId,
              status: "FAILED",
              error: heldReason,
            });
            await storage.updateJob(waiaJob.id, { status: "FAILED", pending: 0, failed: 1 });
            return res.status(400).json({
              error: heldReason,
              held: true,
              reason: result.reason ?? null,
              heldUntil: result.heldUntil ?? null,
            });
          }

          await storage.updateMessage(waiaMessage.id, { providerMessageId, status: "SENT" });
          await storage.updateJob(waiaJob.id, { status: "COMPLETED", pending: 0, sent: 1 });
          await storage.createAuditLog({
            actorUserId: req.userId!,
            action: "SEND_MESSAGE",
            meta: { entity: "job", entityId: waiaJob.id, messageId: waiaMessage.id, to: waiaTo, provider: "waia", template: template.name },
          });
          return res.json({ job: waiaJob, message: waiaMessage, success: true });
        } catch (err: any) {
          const providerMessage = err?.message ? String(err.message) : "Failed to send template";
          const friendly = waia.friendlyError(err);
          console.error("WAIA template send error:", providerMessage, err?.data);
          await storage.updateMessage(waiaMessage.id, { status: "FAILED", error: providerMessage });
          await storage.updateJob(waiaJob.id, { status: "FAILED", pending: 0, failed: 1 });
          // Surface the provider's own reason (not just "Failed to send").
          const httpStatus = err?.status && err.status >= 400 && err.status < 500 ? 400 : 502;
          return res.status(httpStatus).json({
            error: friendly,
            providerMessage,
            code: err?.code,
            details: err?.data,
          });
        }
      }
      // --- end Coexistence (WAIA) branch ---

      // Free-text/media sends (WHAPI) require a body and any media the message
      // type needs. Coexistence channels returned above and never reach this.
      if (!body) {
        return res.status(400).json({ error: "Missing required fields: body" });
      }

      const mediaRequiredTypes = ["image", "image_buttons", "video_buttons", "document"];
      if (mediaRequiredTypes.includes(messageType) && !mediaUrl) {
        return res.status(400).json({ 
          error: `Media file is required for ${messageType} messages. Please upload a file before sending.` 
        });
      }

      // Check if channel has a valid token
      if (!channel.whapiChannelToken) {
        return res.status(400).json({ 
          error: "Channel is not properly configured. Please contact support or re-authorize this channel." 
        });
      }

      // Get user's active subscription and plan limits
      const subscription = await storage.getActiveSubscriptionForUser(req.userId!);
      if (!subscription) {
        return res.status(400).json({ error: "No active subscription. Please subscribe to a plan." });
      }

      const plan = await storage.getPlan(subscription.planId);
      if (!plan) {
        return res.status(500).json({ error: "Plan not found" });
      }

      // Check daily single message limit (independent of bulk messages)
      // -1 means unlimited
      if (plan.dailyMessagesLimit !== -1) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        
        const todaysJobs = await storage.getJobsForUser(req.userId!);
        const todaysSingleMessages = todaysJobs
          .filter(job => new Date(job.createdAt) >= today && job.type === "SINGLE")
          .reduce((sum, job) => sum + job.total, 0);

        if (todaysSingleMessages >= plan.dailyMessagesLimit) {
          return res.status(400).json({ 
            error: `Daily single message limit reached (${plan.dailyMessagesLimit}). Upgrade plan to send more.`,
            limitReached: true
          });
        }
      }

      // Create job
      const job = await storage.createJob({
        userId: req.userId!,
        channelId,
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

      // Create message record
      const message = await storage.createMessage({
        jobId: job.id,
        to,
        header,
        body,
        footer,
        buttons: buttons || [],
        status: "PENDING",
        messageType: messageType || "text_buttons",
        mediaUrl: mediaUrl || null,
      });

      // Call WHAPI to send the message
      try {
        let whapiResponse;
        const currentMessageType = messageType || "text_buttons";
        
        // Resolve media URL (convert local paths to base64)
        const resolvedMediaUrl = await resolveMediaForWhapi(mediaUrl);

        // Handle different message types
        if (currentMessageType === "text_buttons") {
          // Text with buttons
          const whapiPayload = {
            kind: "interactive" as const,
            type: "button",
            ...(header && { header: { text: header } }),
            body: { text: body },
            ...(footer && { footer: { text: footer } }),
            action: {
              buttons: (buttons || []).map((btn: any) => ({
                type: btn.type || "quick_reply",
                title: btn.text || btn.title || btn,
                id: btn.id || `btn${Math.random().toString(36).substr(2, 9)}`,
                ...(btn.type === "url" && btn.value && { url: btn.value }),
                ...(btn.type === "call" && btn.value && { phone_number: btn.value })
              }))
            }
          };
          whapiResponse = await messaging.sendMessage(channel, to, whapiPayload);
          
        } else if (currentMessageType === "image") {
          // Image only (no buttons)
          whapiResponse = await messaging.sendMessage(channel, to, {
            kind: "media",
            media: resolvedMediaUrl || "",
            caption: body,
            mediaType: "Image",
          });
          
        } else if (currentMessageType === "image_buttons") {
          // Image with buttons - media at ROOT level per WHAPI docs
          const imageButtonPayload = {
            kind: "interactive" as const,
            type: "button",
            ...(resolvedMediaUrl && { media: resolvedMediaUrl }), // Media at root level!
            body: { text: body },
            ...(footer && { footer: { text: footer } }),
            action: {
              buttons: (buttons || []).map((btn: any) => ({
                type: btn.type || "quick_reply",
                title: btn.text || btn.title || btn,
                id: btn.id || `btn${Math.random().toString(36).substr(2, 9)}`,
                ...(btn.type === "url" && btn.value && { url: btn.value }),
                ...(btn.type === "call" && btn.value && { phone_number: btn.value })
              }))
            }
          };
          console.log(`[Single Send] image_buttons with media at root level`);
          whapiResponse = await messaging.sendMessage(channel, to, imageButtonPayload);
          
        } else if (currentMessageType === "video_buttons") {
          // Video with buttons - media at ROOT level per WHAPI docs
          const videoButtonPayload = {
            kind: "interactive" as const,
            type: "button",
            ...(resolvedMediaUrl && { media: resolvedMediaUrl }), // Media at root level!
            body: { text: body },
            ...(footer && { footer: { text: footer } }),
            action: {
              buttons: (buttons || []).map((btn: any) => ({
                type: btn.type || "quick_reply",
                title: btn.text || btn.title || btn,
                id: btn.id || `btn${Math.random().toString(36).substr(2, 9)}`,
                ...(btn.type === "url" && btn.value && { url: btn.value }),
                ...(btn.type === "call" && btn.value && { phone_number: btn.value })
              }))
            }
          };
          console.log(`[Single Send] video_buttons with media at root level`);
          whapiResponse = await messaging.sendMessage(channel, to, videoButtonPayload);
          
        } else if (currentMessageType === "document") {
          // Document (no buttons)
          whapiResponse = await messaging.sendMessage(channel, to, {
            kind: "media",
            media: resolvedMediaUrl || "",
            caption: body,
            mediaType: "Document",
          });
        }

        // Extract provider message ID from WHAPI response
        // WHAPI can return different structures:
        // - Bulk/Interactive: { sent: true, messages: [{ id: "..." }] }
        // - Simple text: { sent: true, message: { id: "..." } }
        // - Legacy: { sent: true, id: "..." }
        const providerMessageId = whapiResponse.messages?.[0]?.id || whapiResponse.message?.id || whapiResponse.id || whapiResponse.message_id;
        
        console.log(`[Single Send] Message to ${to}:`);
        console.log(`[Single Send] Full WHAPI response:`, JSON.stringify(whapiResponse, null, 2));
        console.log(`[Single Send] Provider ID extracted: ${providerMessageId || 'MISSING'}`);
        
        if (!providerMessageId) {
          console.error(`[Single Send] ERROR: No provider message ID found in response!`);
          console.error(`[Single Send] Response keys:`, Object.keys(whapiResponse));
        }

        // Update message with provider ID and status
        await storage.updateMessage(message.id, {
          providerMessageId,
          status: "SENT",
        });
        
        console.log(`[Send] Updated message ${message.id} with providerMessageId: ${providerMessageId}`);

        // Update job counters and status
        await storage.updateJob(job.id, {
          status: "COMPLETED",
          pending: 0,
          sent: 1,
        });

        await storage.createAuditLog({
          actorUserId: req.userId!,
          action: "SEND_MESSAGE",
          meta: {
            entity: "job",
            entityId: job.id,
            messageId: message.id,
            to,
            providerMessageId: whapiResponse.id || whapiResponse.message_id
          },
        });

        res.json({ job, message, success: true });

      } catch (whapiError: any) {
        console.error("Message send error:", whapiError);
        
        // Extract error message - handle both string errors and complex objects
        let errorMessage = "Failed to send message";
        if (whapiError.message) {
          errorMessage = typeof whapiError.message === "string" 
            ? whapiError.message 
            : JSON.stringify(whapiError.message);
        } else if (whapiError.error) {
          errorMessage = typeof whapiError.error === "string" 
            ? whapiError.error 
            : JSON.stringify(whapiError.error);
        } else if (typeof whapiError === "string") {
          errorMessage = whapiError;
        }
        
        // Never persist or return raw upstream billing text to the end user.
        const publicError =
          publicProviderErrorText(errorMessage) ?? "Failed to send message";
        if (isWaiaBillingError(errorMessage)) {
          await storage.updateChannel(channel.id, { lastError: errorMessage });
        }

        // Update message status to failed
        await storage.updateMessage(message.id, {
          status: "FAILED",
          error: publicError
        });

        // Update job counters and status
        await storage.updateJob(job.id, {
          status: "FAILED",
          pending: 0,
          failed: 1,
        });

        return res.status(500).json({ 
          error: "Failed to send message. Please try again later.",
          details: publicError 
        });
      }

    } catch (error: any) {
      console.error("Send message error:", error);
      res.status(500).json({ error: "Failed to send message" });
    }
  });

  // Send bulk messages with controlled speed
  app.post("/api/messages/bulk", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { channelId, rows } = req.body;

      if (!channelId || !rows || !Array.isArray(rows) || rows.length === 0) {
        return res.status(400).json({ error: "channelId and rows are required" });
      }

      // Check user status
      const user = await storage.getUser(req.userId!);
      if (!user || user.status !== "active") {
        return res.status(403).json({ error: "Account is not active" });
      }

      // Check channel - use effective user ID for impersonation support
      const effectiveUserId = getEffectiveUserId(req);
      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== effectiveUserId || channel.status !== "ACTIVE") {
        return res.status(403).json({ error: "Channel not available" });
      }

      // Coexistence channels are served by the phonebook bulk queue, which sends
      // an approved Meta template per contact.
      if (channel.provider === "waia") {
        return res.status(400).json({
          error: "Use Phonebook bulk send (one message for all) with an approved Meta template on this channel.",
        });
      }

      // Check if channel has a valid token
      if (!channel.whapiChannelToken) {
        return res.status(400).json({ 
          error: "Channel is not properly configured. Please contact support or re-authorize this channel." 
        });
      }

      // Check subscription and bulk message limit
      const subscription = await storage.getActiveSubscriptionForUser(req.userId!);
      if (!subscription) {
        return res.status(403).json({ error: "Active subscription required" });
      }

      const plan = await storage.getPlan(subscription.planId);
      if (!plan) {
        return res.status(404).json({ error: "Plan not found" });
      }

      // Check for existing running bulk job (only one at a time per user)
      const existingJobs = await storage.getJobsForUser(req.userId!);
      const runningJob = existingJobs.find(j => 
        j.type === "BULK" && 
        (j.status === "PROCESSING" || j.status === "QUEUED" || j.status === "PENDING")
      );
      if (runningJob) {
        return res.status(409).json({ 
          error: "You already have a running bulk campaign. Please wait for it to complete or stop it before starting a new one.",
          runningJobId: runningJob.id
        });
      }

      // Check bulk batch size limit (-1 means unlimited)
      if (plan.bulkMessagesLimit !== -1 && rows.length > plan.bulkMessagesLimit) {
        return res.status(403).json({ 
          error: `Bulk message limit is ${plan.bulkMessagesLimit} messages per batch` 
        });
      }

      // Check daily bulk message limit (independent of single messages)
      // -1 means unlimited
      if (plan.bulkMessagesLimit !== -1) {
        const jobs = await storage.getJobsForUser(req.userId!);
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const bulkMessagesToday = jobs
          .filter(j => new Date(j.createdAt) >= today && j.type === "BULK")
          .reduce((sum, j) => sum + j.total, 0);

        if (bulkMessagesToday + rows.length > plan.bulkMessagesLimit) {
          return res.status(403).json({ 
            error: `Daily bulk message limit would be exceeded. Today: ${bulkMessagesToday}/${plan.bulkMessagesLimit}` 
          });
        }
      }

      // WhatsApp can temporarily restrict bulk messaging on a number. Check
      // before creating the job so the client gets a specific warning.
      const bulkTimelock = await whapiBulkTimelockBlock(channel);
      if (bulkTimelock) {
        return res.status(429).json(bulkTimelock);
      }

      // Create job
      const job = await storage.createJob({
        userId: req.userId!,
        channelId,
        type: "BULK",
        status: "PENDING",
        total: rows.length,
        queued: rows.length,
        pending: 0,
        sent: 0,
        delivered: 0,
        read: 0,
        failed: 0,
        replied: 0,
      });

      // Create messages with enhanced data
      for (const row of rows) {
        const buttons = [];
        // Use user-provided button IDs if available, otherwise auto-generate
        if (row.button1) {
          const buttonId = row.button1_id || `btn1_${Date.now()}`;
          buttons.push({ type: "quick_reply", title: row.button1, id: buttonId });
        }
        if (row.button2) {
          const buttonId = row.button2_id || `btn2_${Date.now()}`;
          buttons.push({ type: "quick_reply", title: row.button2, id: buttonId });
        }
        if (row.button3) {
          const buttonId = row.button3_id || `btn3_${Date.now()}`;
          buttons.push({ type: "quick_reply", title: row.button3, id: buttonId });
        }

        await storage.createMessage({
          jobId: job.id,
          to: row.phone,
          name: row.name || "",
          email: row.email || null,
          body: row.bodyText || row.message || "",
          header: row.headerMsg || null,
          footer: row.footerText || null,
          buttons: normalizeButtons(buttons),
          status: "QUEUED",
        });
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "SEND_BULK",
        meta: {
          entity: "job",
          entityId: job.id,
          type: "BULK",
          count: rows.length
        },
      });

      // Start background processing with controlled delays
      processBulkJob(job.id, channel).catch(err => {
        console.error(`Bulk job ${job.id} processing error:`, err);
      });

      res.json(job);
    } catch (error: any) {
      console.error("Bulk send error:", error);
      res.status(500).json({ error: "Failed to send bulk messages" });
    }
  });

  // Background processing for bulk jobs with controlled delays
  async function processBulkJob(jobId: number, channel: any) {
    // Coexistence channels send one approved Meta template per contact through
    // a provider-specific queue with its own pacing and rate-limit handling.
    if (channel?.provider === "waia") {
      return processWaiaBulkJob(jobId, channel);
    }
    try {
      // Get speed settings
      const minDelaySetting = await storage.getSetting("bulk_send_min_delay");
      const maxDelaySetting = await storage.getSetting("bulk_send_max_delay");
      const minDelay = parseInt(minDelaySetting?.value || "10") * 1000; // Convert to ms
      const maxDelay = parseInt(maxDelaySetting?.value || "20") * 1000; // Convert to ms

      // Get all queued messages for this job
      const messages = await storage.getMessagesForJob(jobId);
      const queuedMessages = messages.filter(m => m.status === "QUEUED");

      if (queuedMessages.length === 0) {
        await storage.updateJob(jobId, { status: "COMPLETED" });
        return;
      }

      // Update job status to processing
      await storage.updateJob(jobId, { status: "PROCESSING" });

      // Track accurate counters instead of filtering stale array
      let queuedCount = queuedMessages.length;
      let pendingCount = 0;
      let sentCount = messages.filter(m => m.status === "SENT").length;
      let failedCount = messages.filter(m => m.status === "FAILED").length;

      // Process messages one by one with random delays
      for (const message of queuedMessages) {
        // Check if job was paused
        const currentJob = await storage.getJob(jobId);
        if (!currentJob || currentJob.status === "PAUSED") {
          console.log(`[Job ${jobId}] Job was paused, stopping processing`);
          return;
        }
        
        // Check daily bulk message limit during processing
        const job = await storage.getJob(jobId);
        if (job) {
          const user = await storage.getUser(job.userId);
          if (user) {
            const subscription = await storage.getActiveSubscriptionForUser(job.userId);
            if (subscription) {
              const plan = await storage.getPlan(subscription.planId);
              if (plan && plan.bulkMessagesLimit !== -1) {
                const jobs = await storage.getJobsForUser(job.userId);
                const today = new Date();
                today.setHours(0, 0, 0, 0);
                const bulkMessagesSentToday = jobs
                  .filter(j => new Date(j.createdAt) >= today && j.type === "BULK")
                  .reduce((sum, j) => sum + j.sent + j.delivered + j.read, 0);
                
                if (bulkMessagesSentToday >= plan.bulkMessagesLimit) {
                  console.log(`[Job ${jobId}] Daily bulk limit reached (${bulkMessagesSentToday}/${plan.bulkMessagesLimit}), pausing job`);
                  await storage.updateJob(jobId, { status: "PAUSED" });
                  return;
                }
              }
            }
          }
        }
        
        try {
          console.log(`[Bulk Send] Processing message ${message.id} to ${message.to}`);
          console.log(`[Bulk Send] Raw message data:`, JSON.stringify({
            id: message.id,
            messageType: message.messageType,
            buttons: message.buttons,
            body: message.body?.substring(0, 50),
            mediaUrl: message.mediaUrl,
          }, null, 2));
          
          // Update message to pending
          await storage.updateMessage(message.id, { status: "PENDING" });
          queuedCount--;
          pendingCount++;
          await storage.updateJob(jobId, { queued: queuedCount, pending: pendingCount });

          // Get message type and buttons
          const messageType = message.messageType || "text_buttons";
          
          // Parse buttons - they might be JSON string or already an array
          let buttons: any[] = [];
          try {
            if (message.buttons) {
              if (typeof message.buttons === 'string') {
                try {
                  buttons = JSON.parse(message.buttons);
                  console.log(`[Bulk Send] Parsed buttons from JSON string: ${buttons.length} buttons`);
                } catch (parseErr) {
                  console.warn(`[Bulk Send] Failed to parse buttons as JSON, treating as empty:`, message.buttons);
                  buttons = [];
                }
              } else if (Array.isArray(message.buttons)) {
                buttons = message.buttons;
                console.log(`[Bulk Send] Buttons already array: ${buttons.length} buttons`);
              }
            }
            
            console.log(`[Bulk Send] Raw buttons before transform:`, JSON.stringify(buttons.slice(0, 1), null, 2));
            
            // Transform buttons: map "text" field to "title" for WHAPI compatibility
            // WHAPI expects "title", but buttons are stored with "text" field
            buttons = buttons.map((btn: any) => {
              const transformed: any = {
                id: btn.id,
                type: btn.type,
              };
              // Use "title" if it exists, otherwise use "text" and rename it
              if (btn.title) {
                transformed.title = btn.title;
              } else if (btn.text) {
                transformed.title = btn.text;  // Map "text" to "title" for WHAPI
              }
              // Include optional fields for button types that need them
              if (btn.phone_number) transformed.phone_number = btn.phone_number;
              if (btn.url) transformed.url = btn.url;
              if (btn.copy_code) transformed.copy_code = btn.copy_code;
              return transformed;
            });
            
            console.log(`[Bulk Send] Transformed buttons:`, JSON.stringify(buttons.slice(0, 1), null, 2));
            console.log(`[Bulk Send] Message type: ${messageType}, buttons count: ${buttons.length}`);
          } catch (btnErr: any) {
            console.error(`[Bulk Send] ERROR transforming buttons:`, btnErr?.message || btnErr);
            throw new Error(`Failed to process buttons: ${btnErr?.message || 'Unknown error'}`);
          }
          
          // Resolve media URL (convert local paths to base64)
          const resolvedMediaUrl = await resolveMediaForWhapi(message.mediaUrl);

          // Send message via WHAPI based on message type
          let result;
          
          switch (messageType) {
            case "image":
              // Send image without buttons
              result = await messaging.sendMessage(channel, message.to, {
                kind: "media",
                media: resolvedMediaUrl || "",
                caption: message.body || "",
                mediaType: "Image",
              });
              break;
              
            case "image_buttons": {
              // Send image with buttons - media at ROOT level per WHAPI docs
              const imgPayload = {
                kind: "interactive" as const,
                type: "button",
                ...(resolvedMediaUrl && { media: resolvedMediaUrl }), // Media at root level!
                body: { text: message.body || "No message" },
                footer: message.footer ? { text: message.footer } : undefined,
                action: { buttons },
              };
              console.log(`[Bulk Send] image_buttons payload:`, JSON.stringify(imgPayload, null, 2));
              result = await messaging.sendMessage(channel, message.to, imgPayload);
              break;
            }
              
            case "video_buttons": {
              // Send video with buttons - media at ROOT level per WHAPI docs
              const vidPayload = {
                kind: "interactive" as const,
                type: "button",
                ...(resolvedMediaUrl && { media: resolvedMediaUrl }), // Media at root level!
                body: { text: message.body || "No message" },
                footer: message.footer ? { text: message.footer } : undefined,
                action: { buttons },
              };
              console.log(`[Bulk Send] video_buttons payload:`, JSON.stringify(vidPayload, null, 2));
              result = await messaging.sendMessage(channel, message.to, vidPayload);
              break;
            }
              
            case "document":
              // Send document file
              result = await messaging.sendMessage(channel, message.to, {
                kind: "media",
                media: resolvedMediaUrl || "",
                caption: message.body || "",
                mediaType: "Document",
              });
              break;
              
            case "text_buttons":
            default:
              // Send text with buttons or simple text
              if (buttons.length > 0) {
                // Send interactive message with buttons
                const txtButtonPayload = {
                  kind: "interactive" as const,
                  type: "button",
                  header: message.header ? { text: message.header } : undefined,
                  body: { text: message.body || "No message" },
                  footer: message.footer ? { text: message.footer } : undefined,
                  action: { buttons },
                };
                console.log(`[Bulk Send] text_buttons payload for ${message.to}:`, JSON.stringify(txtButtonPayload, null, 2));
                console.log(`[Bulk Send] Buttons array type:`, Array.isArray(buttons), `length: ${buttons.length}`);
                console.log(`[Bulk Send] First button:`, buttons[0] ? JSON.stringify(buttons[0]) : "NO BUTTONS");
                result = await messaging.sendMessage(channel, message.to, txtButtonPayload);
              } else {
                // Send simple text message
                result = await messaging.sendMessage(channel, message.to, {
                  kind: "text",
                  body: message.body || "No message",
                });
              }
              break;
          }

          console.log(`[Bulk Send] WHAPI result status:`, {
            resultExists: !!result,
            resultSent: result?.sent,
            resultError: result?.error,
            resultMessage: result?.message,
          });
          
          if (result && result.sent) {
            // Extract provider message ID from WHAPI response
            // WHAPI can return different structures:
            // - Bulk/Interactive: { sent: true, messages: [{ id: "..." }] }
            // - Simple text: { sent: true, message: { id: "..." } }
            // - Legacy: { sent: true, id: "..." }
            const providerMessageId = result.messages?.[0]?.id || result.message?.id || result.id || result.message_id;
            
            console.log(`[Bulk Send] SUCCESS - Message ${message.id} to ${message.to}:`);
            console.log(`[Bulk Send] Full WHAPI response:`, JSON.stringify(result, null, 2));
            console.log(`[Bulk Send] Provider ID extracted: ${providerMessageId || 'MISSING'}`);
            
            if (!providerMessageId) {
              console.error(`[Bulk Send] ERROR: No provider message ID found in response!`);
              console.error(`[Bulk Send] Response keys:`, Object.keys(result));
            }
            
            await storage.updateMessage(message.id, { 
              status: "SENT",
              providerMessageId,
              sentAt: new Date(),
            });
            pendingCount--;
            sentCount++;
            await storage.updateJob(jobId, { pending: pendingCount, sent: sentCount });
          } else {
            // Message send failed - log full response for debugging
            console.error(`[Bulk Send] FAILED - Message ${message.id} to ${message.to}`);
            console.error(`[Bulk Send] Full WHAPI result:`, JSON.stringify(result, null, 2));
            
            // Properly extract error message from WHAPI response
            let errorMessage = "Failed to send";
            if (result?.message) {
              errorMessage = typeof result.message === "string" 
                ? result.message 
                : JSON.stringify(result.message);
            } else if (result?.error) {
              errorMessage = typeof result.error === "string" 
                ? result.error 
                : JSON.stringify(result.error);
            } else if (result === undefined) {
              errorMessage = "The provider returned an empty response";
            } else if (result === null) {
              errorMessage = "The provider returned an empty response";
            } else {
              errorMessage = `The provider returned an unexpected response: ${JSON.stringify(result)}`;
            }
            throw new Error(errorMessage);
          }

          // Random delay before next message (unless it's the last one)
          if (message.id !== queuedMessages[queuedMessages.length - 1].id) {
            const delay = Math.floor(Math.random() * (maxDelay - minDelay + 1)) + minDelay;
            await new Promise(resolve => setTimeout(resolve, delay));
          }
        } catch (msgError: any) {
          console.error(`[Bulk Send] EXCEPTION - Failed to send message ${message.id}:`, msgError);
          console.error(`[Bulk Send] Error type:`, typeof msgError);
          console.error(`[Bulk Send] Error keys:`, Object.keys(msgError || {}));
          console.error(`[Bulk Send] Full error object:`, JSON.stringify(msgError, null, 2).substring(0, 500));
          
          // Extract error message - handle all error types properly
          let errorMessage = "Unknown error";
          
          // Try multiple ways to extract a meaningful error message
          if (typeof msgError === "string") {
            errorMessage = msgError;
          } else if (msgError?.message) {
            if (typeof msgError.message === "string") {
              errorMessage = msgError.message;
            } else {
              try {
                errorMessage = JSON.stringify(msgError.message);
              } catch {
                errorMessage = String(msgError.message);
              }
            }
          } else if (msgError?.error) {
            if (typeof msgError.error === "string") {
              errorMessage = msgError.error;
            } else {
              try {
                errorMessage = JSON.stringify(msgError.error);
              } catch {
                errorMessage = String(msgError.error);
              }
            }
          } else if (msgError instanceof Error) {
            errorMessage = msgError.toString();
          } else {
            try {
              errorMessage = JSON.stringify(msgError);
            } catch {
              errorMessage = String(msgError);
            }
          }
          
          // Safety check: ensure it's not [object Object]
          if (errorMessage === "[object Object]") {
            errorMessage = `Error (${typeof msgError}): ${Object.keys(msgError || {}).join(", ")}`;
          }
          
          console.error(`[Bulk Send] Extracted error message: ${errorMessage}`);

          if (isWaiaBillingError(errorMessage)) {
            await storage.updateChannel(channel.id, { lastError: errorMessage });
          }
          const publicError =
            publicProviderErrorText(errorMessage) ?? "Failed to send";

          await storage.updateMessage(message.id, { 
            status: "FAILED",
            error: publicError,
          });
          pendingCount--;
          failedCount++;
          await storage.updateJob(jobId, { pending: pendingCount, failed: failedCount });
        }
      }

      // Mark job as completed
      await storage.updateJob(jobId, { status: "COMPLETED" });
    } catch (error: any) {
      console.error(`Bulk job ${jobId} processing error:`, error);
      await storage.updateJob(jobId, { status: "FAILED" });
    }
  }

  // ============================================================================
  // Coexistence (Meta template) bulk queue
  // ============================================================================
  // WAIA accepts 20 messages/second per number, so the burst limit is not the
  // binding constraint for a campaign — Meta's daily conversation cap is (250/day
  // on TIER_250). Spacing one template every `waia_bulk_min_delay_ms` (default
  // 1 s) keeps a campaign far below the per-number and per-account limits, and a
  // 429 is waited out (Retry-After) instead of burning the contact.
  async function processWaiaBulkJob(jobId: number, channel: any) {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const retryAfterSeconds = (err: any): number => {
      const raw =
        err?.data?.error?.retryAfterSeconds ??
        err?.data?.retryAfterSeconds ??
        err?.data?.error?.details?.retryAfterSeconds;
      const seconds = parseInt(String(raw ?? "5"), 10);
      return Math.min(Math.max(Number.isFinite(seconds) ? seconds : 5, 1), 120);
    };

    try {
      const delaySetting = await storage.getSetting("waia_bulk_min_delay_ms");
      const parsedDelay = parseInt(delaySetting?.value || "1000", 10);
      const minDelayMs = Math.min(Math.max(Number.isFinite(parsedDelay) ? parsedDelay : 1000, 500), 60000);

      const messages = await storage.getMessagesForJob(jobId);
      const queuedMessages = messages.filter((m) => m.status === "QUEUED");

      if (queuedMessages.length === 0) {
        await storage.updateJob(jobId, { status: "COMPLETED" });
        return;
      }

      await storage.updateJob(jobId, { status: "PROCESSING" });

      let queuedCount = queuedMessages.length;
      let pendingCount = 0;
      let sentCount = messages.filter((m) => m.status === "SENT").length;
      let failedCount = messages.filter((m) => m.status === "FAILED").length;
      let processed = 0;

      for (const message of queuedMessages) {
        const currentJob = await storage.getJob(jobId);
        if (!currentJob || currentJob.status === "PAUSED") {
          console.log(`[WAIA Bulk ${jobId}] Job was paused, stopping processing`);
          return;
        }

        await storage.updateMessage(message.id, { status: "PENDING" });
        queuedCount--;
        pendingCount++;
        await storage.updateJob(jobId, { queued: queuedCount, pending: pendingCount });

        const storedParams = message.waiaTemplateParams;
        const params = Array.isArray(storedParams) ? storedParams.map(String) : [];
        const template = message.waiaTemplateId
          ? await storage.getWaiaTemplate(message.waiaTemplateId)
          : null;

        if (!template) {
          await storage.updateMessage(message.id, {
            status: "FAILED",
            error: "The Meta template used by this campaign is no longer available.",
          });
          pendingCount--;
          failedCount++;
          await storage.updateJob(jobId, { pending: pendingCount, failed: failedCount });
          processed++;
          continue;
        }

        let result: any = null;
        let failureReason: string | null = null;
        let rateLimited = false;

        for (let attempt = 0; ; attempt++) {
          try {
            result = await messaging.sendTemplate(channel, message.to, {
              name: template.name,
              language: template.language,
              params,
            });
            break;
          } catch (err: any) {
            if (err?.status === 429) {
              if (attempt < 3) {
                const wait = retryAfterSeconds(err);
                console.warn(
                  `[WAIA Bulk ${jobId}] Rate limited on ${message.to}; waiting ${wait}s before retrying`
                );
                await sleep(wait * 1000);
                continue;
              }
              rateLimited = true;
              break;
            }
            failureReason = err?.message ? String(err.message) : waia.friendlyError(err);
            break;
          }
        }

        if (rateLimited) {
          // Hand the contact back to the queue and pause: the provider limit is
          // temporary, so resuming later must pick this message up again.
          await storage.updateMessage(message.id, { status: "QUEUED" });
          pendingCount--;
          queuedCount++;
          await storage.updateJob(jobId, {
            status: "PAUSED",
            queued: queuedCount,
            pending: pendingCount,
          });
          console.warn(
            `[WAIA Bulk ${jobId}] Provider still rate limited — campaign paused, resume it later`
          );
          return;
        }

        if (failureReason) {
          console.error(`[WAIA Bulk ${jobId}] Failed ${message.id} → ${message.to}: ${failureReason}`);
          if (isWaiaBillingError(failureReason)) {
            await storage.updateChannel(channel.id, { lastError: failureReason });
          }
          await storage.updateMessage(message.id, {
            status: "FAILED",
            error: publicProviderErrorText(failureReason) ?? "Failed to send",
          });
          pendingCount--;
          failedCount++;
          await storage.updateJob(jobId, { pending: pendingCount, failed: failedCount });
        } else if (String(result?.status || "").toLowerCase() === "held") {
          // 202 + held is a terminal marketing/quota hold: never sent.
          const heldReason = `Message held by the provider${result?.reason ? ` (${result.reason})` : ""}${
            result?.heldUntil ? ` until ${result.heldUntil}` : ""
          } — it was not sent.`;
          await storage.updateMessage(message.id, {
            providerMessageId: result?.id ?? null,
            status: "FAILED",
            error: heldReason,
          });
          pendingCount--;
          failedCount++;
          await storage.updateJob(jobId, { pending: pendingCount, failed: failedCount });
        } else {
          const providerMessageId =
            result?.id || result?.message?.id || result?.messages?.[0]?.id || null;
          await storage.updateMessage(message.id, {
            providerMessageId,
            status: "SENT",
            sentAt: new Date(),
          });
          pendingCount--;
          sentCount++;
          await storage.updateJob(jobId, { pending: pendingCount, sent: sentCount });
        }

        processed++;
        if (processed < queuedMessages.length) {
          await sleep(minDelayMs);
        }
      }

      await storage.updateJob(jobId, { status: "COMPLETED" });
    } catch (error: any) {
      console.error(`WAIA bulk job ${jobId} processing error:`, error);
      await storage.updateJob(jobId, { status: "FAILED" });
    }
  }

  // ============================================================================
  // JOBS
  // ============================================================================

  // Get user jobs
  app.get("/api/jobs", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const jobs = await storage.getJobsForUser(effectiveUserId);
      res.json(jobs);
    } catch (error: any) {
      console.error("Get jobs error:", error);
      res.status(500).json({ error: "Failed to fetch jobs" });
    }
  });


  // ============================================================================
  // TEMPLATES
  // ============================================================================

  // Helper function to convert media upload to URL
  const getMediaUrl = (mediaUpload: any): string | null => {
    if (!mediaUpload) return null;
    
    // For locally stored files, return the file path
    if (mediaUpload.whapiMediaId?.startsWith('local-') && mediaUpload.fileName) {
      return `/uploads/${mediaUpload.fileName}`;
    }
    
    // For WHAPI-hosted media, return the media ID
    return mediaUpload.whapiMediaId || null;
  };

  // Helper function to resolve media URL for WHAPI
  // Converts local file paths to base64 data that WHAPI can use
  const resolveMediaForWhapi = async (mediaUrl: string | null): Promise<string | null> => {
    if (!mediaUrl) return null;
    
    // If it's already base64 data, return as-is
    if (mediaUrl.startsWith('data:')) {
      return mediaUrl;
    }
    
    // If it's a local file path (starts with /uploads/), read and convert to base64
    if (mediaUrl.startsWith('/uploads/')) {
      try {
        const fileName = mediaUrl.replace('/uploads/', '');
        const filePath = resolveUploadPath(fileName);
        
        // Check if file exists
        if (!filePath || !fs.existsSync(filePath)) {
          console.error(`[Media Resolver] File not found: ${filePath ?? mediaUrl}`);
          return null;
        }
        
        // Read file and convert to base64
        const fileBuffer = fs.readFileSync(filePath);
        const base64Data = fileBuffer.toString('base64');
        
        // Detect MIME type from file extension
        const ext = path.extname(fileName).toLowerCase();
        const mimeTypes: Record<string, string> = {
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.png': 'image/png',
          '.gif': 'image/gif',
          '.webp': 'image/webp',
          '.mp4': 'video/mp4',
          '.mpeg': 'video/mpeg',
          '.mov': 'video/quicktime',
          '.avi': 'video/x-msvideo',
          '.pdf': 'application/pdf',
          '.doc': 'application/msword',
          '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          '.xls': 'application/vnd.ms-excel',
          '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        };
        
        const mimeType = mimeTypes[ext] || 'application/octet-stream';
        const dataUrl = `data:${mimeType};base64,${base64Data}`;
        
        console.log(`[Media Resolver] Converted local file ${fileName} to base64 (${(base64Data.length / 1024).toFixed(2)}KB)`);
        return dataUrl;
      } catch (error) {
        console.error(`[Media Resolver] Error reading file:`, error);
        return null;
      }
    }
    
    // Otherwise, assume it's a URL or WHAPI media ID
    return mediaUrl;
  };

  // Get templates
  app.get("/api/templates", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const templates = await storage.getTemplatesForUser(effectiveUserId);
      
      // Resolve media URLs for templates with media uploads
      const templatesWithMedia = await Promise.all(
        templates.map(async (template) => {
          if (template.mediaUploadId) {
            const mediaUpload = await storage.getMediaUpload(template.mediaUploadId);
            return {
              ...template,
              mediaUrl: getMediaUrl(mediaUpload),
              mediaUploadId: template.mediaUploadId, // Keep the ID for editing
            };
          }
          return { ...template, mediaUrl: null };
        })
      );
      
      res.json(templatesWithMedia);
    } catch (error: any) {
      console.error("Get templates error:", error);
      res.status(500).json({ error: "Failed to fetch templates" });
    }
  });

  // Create template
  app.post("/api/templates", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      // Validate request body
      const validationResult = insertTemplateSchema.extend({ userId: z.number() }).safeParse({
        ...req.body,
        userId: effectiveUserId
      });

      if (!validationResult.success) {
        return res.status(400).json({ 
          error: "Validation failed", 
          details: validationResult.error.flatten() 
        });
      }

      const { title, header, body, footer, buttons, messageType, mediaUploadId } = validationResult.data;

      // Validate media upload ownership if provided
      if (mediaUploadId) {
        const mediaUpload = await storage.getMediaUpload(mediaUploadId);
        if (!mediaUpload || mediaUpload.userId !== effectiveUserId) {
          return res.status(404).json({ error: "Media upload not found or access denied" });
        }
      }

      const template = await storage.createTemplate({
        userId: effectiveUserId,
        title,
        header,
        body,
        footer,
        buttons: buttons || [],
        messageType: messageType || "text_buttons",
        mediaUploadId: mediaUploadId || null,
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "CREATE",
        meta: {
          entity: "template",
          entityId: template.id,
          title
        },
      });

      // Resolve media URL if present
      let responseTemplate = { ...template, mediaUrl: null as string | null };
      if (template.mediaUploadId) {
        const mediaUpload = await storage.getMediaUpload(template.mediaUploadId);
        responseTemplate.mediaUrl = getMediaUrl(mediaUpload);
      }

      res.json(responseTemplate);
    } catch (error: any) {
      console.error("Create template error:", error);
      res.status(500).json({ error: "Failed to create template" });
    }
  });

  // Update template
  app.put("/api/templates/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const templateId = parseInt(req.params.id);
      const template = await storage.getTemplate(templateId);

      if (!template || template.userId !== req.userId!) {
        return res.status(404).json({ error: "Template not found" });
      }

      const { title, header, body, footer, buttons, messageType, mediaUploadId } = req.body;
      
      // Validate media upload ownership if provided
      if (mediaUploadId !== undefined && mediaUploadId !== null) {
        const mediaUpload = await storage.getMediaUpload(mediaUploadId);
        if (!mediaUpload || mediaUpload.userId !== req.userId!) {
          return res.status(404).json({ error: "Media upload not found or access denied" });
        }
      }
      
      const updated = await storage.updateTemplate(templateId, {
        title,
        header,
        body,
        footer,
        buttons,
        messageType,
        mediaUploadId,
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE",
        meta: {
          entity: "template",
          entityId: templateId,
          title
        },
      });

      // Resolve media URL if present
      let responseTemplate = { ...updated, mediaUrl: null as string | null };
      if (updated?.mediaUploadId) {
        const mediaUpload = await storage.getMediaUpload(updated.mediaUploadId);
        responseTemplate.mediaUrl = getMediaUrl(mediaUpload);
      }

      res.json(responseTemplate);
    } catch (error: any) {
      console.error("Update template error:", error);
      res.status(500).json({ error: "Failed to update template" });
    }
  });

  // Delete template
  app.delete("/api/templates/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const templateId = parseInt(req.params.id);
      const template = await storage.getTemplate(templateId);

      if (!template || template.userId !== req.userId!) {
        return res.status(404).json({ error: "Template not found" });
      }

      await storage.deleteTemplate(templateId);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "DELETE",
        meta: {
          entity: "template",
          entityId: templateId,
          title: template.title
        },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete template error:", error);
      res.status(500).json({ error: "Failed to delete template" });
    }
  });

  // ============================================================================
  // PHONEBOOKS
  // ============================================================================

  // Phonebook contacts are paginated so a phonebook with thousands of contacts
  // never returns its whole payload in one response.
  const PHONEBOOK_CONTACTS_DEFAULT_LIMIT = 100;
  const PHONEBOOK_CONTACTS_MAX_LIMIT = 200;
  const parsePhonebookContactsLimit = (value: unknown): number => {
    const limit = parseInt(String(value ?? ""), 10);
    if (!Number.isFinite(limit) || limit <= 0) return PHONEBOOK_CONTACTS_DEFAULT_LIMIT;
    return Math.min(limit, PHONEBOOK_CONTACTS_MAX_LIMIT);
  };
  const parsePhonebookContactsOffset = (value: unknown): number => {
    const offset = parseInt(String(value ?? ""), 10);
    return Number.isFinite(offset) && offset > 0 ? offset : 0;
  };

  // Get phonebooks
  app.get("/api/phonebooks", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const phonebooks = await storage.getPhonebooksForUser(effectiveUserId);
      const contactCounts = await storage.getContactCountsForPhonebooks(
        phonebooks.map((phonebook) => phonebook.id)
      );

      const phonebooksWithCount = phonebooks.map((phonebook) => ({
        ...phonebook,
        contactCount: contactCounts.get(phonebook.id) ?? 0,
      }));

      res.json(phonebooksWithCount);
    } catch (error: any) {
      console.error("Get phonebooks error:", error);
      res.status(500).json({ error: "Failed to fetch phonebooks" });
    }
  });

  // Export contacts from WHAPI channel as CSV (must be before :id route)
  app.get("/api/phonebooks/export-contacts", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const user = await storage.getUser(effectiveUserId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // contactExportAllowed on user is an admin override - if enabled, skip plan check
      if (!user.contactExportAllowed) {
        // Fall back to plan-level check
        const subscription = await storage.getActiveSubscriptionForUser(effectiveUserId);
        if (!subscription) {
          return res.status(403).json({ error: "Active subscription required for contact export." });
        }
        const plan = await storage.getPlan(subscription.planId);
        if (!plan || !(plan as any).contactExportEnabled) {
          return res.status(403).json({ error: "Contact export is not available in your current plan." });
        }
      }

      const channels = await storage.getChannelsForUser(effectiveUserId);
      const activeChannel = channels.find((ch: any) => ch.status === "ACTIVE" && ch.authStatus === "AUTHORIZED");
      if (!activeChannel?.whapiChannelToken) {
        return res.status(400).json({ error: "No active authorized channel found." });
      }

      const response = await fetch("https://gate.whapi.cloud/contacts?count=500", {
        method: "GET",
        headers: {
          "accept": "application/json",
          "Authorization": `Bearer ${activeChannel.whapiChannelToken}`,
        },
      });

      if (!response.ok) {
        const errText = await response.text();
        console.error("[Export Contacts] WHAPI error:", response.status, errText);
        return res.status(500).json({ error: "Could not fetch contacts from WhatsApp. Please try again." });
      }

      const data = await response.json() as any;
      console.log("[Export Contacts] WHAPI response keys:", Object.keys(data));
      const contacts = data.contacts || (Array.isArray(data) ? data : []);

      let csv = "id,name,saved\n";
      for (const contact of contacts) {
        const id = (contact.id || "").replace(/"/g, '""');
        const name = (contact.name || "").replace(/"/g, '""');
        const saved = contact.saved ? "true" : "false";
        csv += `"${id}","${name}","${saved}"\n`;
      }

      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", 'attachment; filename="whatsapp-contacts.csv"');
      res.send(csv);
    } catch (error: any) {
      console.error("Export contacts error:", error);
      res.status(500).json({ error: "Failed to export contacts" });
    }
  });

  // Get sample CSV template (must be before :id route)
  app.get("/api/phonebooks/sample-csv", requireAuth, async (req: AuthRequest, res: Response) => {
    const sampleCSV = `phone_number,name,email,header,body,footer,button1_text,button2_text,button3_text,button1_id,button2_id,button3_id
+97312345678,John Doe,john@example.com,Hello!,This is a test message,Thank you,Option 1,Option 2,Option 3,btn1_custom,btn2_custom,btn3_custom
+97398765432,Jane Smith,jane@example.com,,Simple message without header/footer,,,,,,,`;

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="phonebook-contacts-sample.csv"');
    res.send(sampleCSV);
  });

  // Get single phonebook metadata (contacts are paginated via /contacts)
  app.get("/api/phonebooks/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const phonebookId = parseInt(req.params.id);
      const phonebook = await storage.getPhonebook(phonebookId);

      if (!phonebook || phonebook.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Phonebook not found" });
      }

      const contactCounts = await storage.getContactCountsForPhonebooks([phonebookId]);
      res.json({
        ...phonebook,
        contactCount: contactCounts.get(phonebookId) ?? 0,
      });
    } catch (error: any) {
      console.error("Get phonebook error:", error);
      res.status(500).json({ error: "Failed to fetch phonebook" });
    }
  });

  // Columns available as Meta template-variable sources for this phonebook
  app.get("/api/phonebooks/:id/columns", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const phonebookId = parseInt(req.params.id);

      const phonebook = await storage.getPhonebook(phonebookId);
      if (!phonebook || phonebook.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Phonebook not found" });
      }

      const contacts = await storage.getContactsForPhonebook(phonebookId);
      const columns = collectMappableColumns(phonebook.csvColumns, contacts);

      res.json({
        columns,
        contacts: contacts.length,
        hasCustomColumns: columns.length > MAPPABLE_STANDARD_COLUMNS.length,
      });
    } catch (error: any) {
      console.error("Get phonebook columns error:", error);
      res.status(500).json({ error: "Failed to fetch phonebook columns" });
    }
  });

  // Create phonebook
  app.post("/api/phonebooks", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { name, description } = req.body;

      if (!name || name.trim() === "") {
        return res.status(400).json({ error: "Phonebook name is required" });
      }

      const phonebook = await storage.createPhonebook({
        userId: effectiveUserId,
        name: name.trim(),
        description: description || null,
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "CREATE",
        meta: {
          entity: "phonebook",
          entityId: phonebook.id,
          name
        },
      });

      res.json(phonebook);
    } catch (error: any) {
      console.error("Create phonebook error:", error);
      res.status(500).json({ error: "Failed to create phonebook" });
    }
  });

  // Update phonebook
  app.put("/api/phonebooks/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const phonebookId = parseInt(req.params.id);
      const phonebook = await storage.getPhonebook(phonebookId);

      if (!phonebook || phonebook.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Phonebook not found" });
      }

      const { name, description } = req.body;
      const updated = await storage.updatePhonebook(phonebookId, {
        name,
        description,
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE",
        meta: {
          entity: "phonebook",
          entityId: phonebookId,
          name
        },
      });

      res.json(updated);
    } catch (error: any) {
      console.error("Update phonebook error:", error);
      res.status(500).json({ error: "Failed to update phonebook" });
    }
  });

  // Delete phonebook
  app.delete("/api/phonebooks/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const phonebookId = parseInt(req.params.id);
      const phonebook = await storage.getPhonebook(phonebookId);

      if (!phonebook || phonebook.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Phonebook not found" });
      }

      await storage.deletePhonebook(phonebookId);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "DELETE",
        meta: {
          entity: "phonebook",
          entityId: phonebookId,
          name: phonebook.name
        },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete phonebook error:", error);
      res.status(500).json({ error: "Failed to delete phonebook" });
    }
  });

  // ============================================================================
  // PHONEBOOK CONTACTS
  // ============================================================================

  // Get contacts for a phonebook (paginated, optional search by phone/name)
  app.get("/api/phonebooks/:id/contacts", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const phonebookId = parseInt(req.params.id);
      const phonebook = await storage.getPhonebook(phonebookId);

      if (!phonebook || phonebook.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Phonebook not found" });
      }

      const limit = parsePhonebookContactsLimit(req.query.limit);
      const offset = parsePhonebookContactsOffset(req.query.offset);
      const search = String(req.query.search ?? "").trim();
      const { contacts, total } = await storage.getContactsPage(phonebookId, {
        limit,
        offset,
        search,
      });
      const hasMore = offset + contacts.length < total;
      res.json({
        contacts,
        total,
        limit,
        offset,
        hasMore,
        nextOffset: hasMore ? offset + contacts.length : null,
      });
    } catch (error: any) {
      console.error("Get contacts error:", error);
      res.status(500).json({ error: "Failed to fetch contacts" });
    }
  });

  // Create contact
  app.post("/api/phonebooks/:id/contacts", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const phonebookId = parseInt(req.params.id);
      const phonebook = await storage.getPhonebook(phonebookId);

      if (!phonebook || phonebook.userId !== req.userId!) {
        return res.status(404).json({ error: "Phonebook not found" });
      }

      // Check phonebook limit
      const limit = await getPhonebookLimit(req.userId!);
      if (limit !== null) {
        const contactCounts = await storage.getContactCountsForPhonebooks([phonebookId]);
        const currentCount = contactCounts.get(phonebookId) ?? 0;
        if (currentCount >= limit) {
          return res.status(400).json({ 
            error: `Phonebook limit reached. Your plan allows a maximum of ${limit} contacts per phonebook.`
          });
        }
      }

      const {
        phone,
        name,
        email,
        messageType,
        body,
        mediaUrl,
        button1Text,
        button1Type,
        button1Value,
        button1Id,
        button2Text,
        button2Type,
        button2Value,
        button2Id,
        button3Text,
        button3Type,
        button3Value,
        button3Id,
      } = req.body;

      if (!phone || !name || !body) {
        return res.status(400).json({ error: "Phone, name, and message body are required" });
      }

      const contact = await storage.createContact({
        phonebookId,
        phone,
        name,
        email: email || null,
        messageType: messageType || "text_buttons",
        body,
        mediaUrl: mediaUrl || null,
        button1Text: button1Text || null,
        button1Type: button1Type || null,
        button1Value: button1Value || null,
        button1Id: button1Id || null,
        button2Text: button2Text || null,
        button2Type: button2Type || null,
        button2Value: button2Value || null,
        button2Id: button2Id || null,
        button3Text: button3Text || null,
        button3Type: button3Type || null,
        button3Value: button3Value || null,
        button3Id: button3Id || null,
      });

      res.json(contact);
    } catch (error: any) {
      console.error("Create contact error:", error);
      res.status(500).json({ error: "Failed to create contact" });
    }
  });

  // Update contact
  app.put("/api/contacts/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const contactId = parseInt(req.params.id);
      const contact = await storage.getContact(contactId);

      if (!contact) {
        return res.status(404).json({ error: "Contact not found" });
      }

      // Verify ownership through phonebook
      const phonebook = await storage.getPhonebook(contact.phonebookId);
      if (!phonebook || phonebook.userId !== req.userId!) {
        return res.status(403).json({ error: "Access denied" });
      }

      const updated = await storage.updateContact(contactId, req.body);
      res.json(updated);
    } catch (error: any) {
      console.error("Update contact error:", error);
      res.status(500).json({ error: "Failed to update contact" });
    }
  });

  // Delete contact
  app.delete("/api/contacts/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const contactId = parseInt(req.params.id);
      const contact = await storage.getContact(contactId);

      if (!contact) {
        return res.status(404).json({ error: "Contact not found" });
      }

      // Verify ownership through phonebook
      const phonebook = await storage.getPhonebook(contact.phonebookId);
      if (!phonebook || phonebook.userId !== req.userId!) {
        return res.status(403).json({ error: "Access denied" });
      }

      await storage.deleteContact(contactId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete contact error:", error);
      res.status(500).json({ error: "Failed to delete contact" });
    }
  });

  // ============================================================================
  // MEDIA UPLOADS
  // ============================================================================

  // Upload media - Local storage only (instant)
  app.post("/api/media/upload", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { file, fileType, fileName } = req.body;

      if (!file || !fileType) {
        return res.status(400).json({ error: "File data and fileType are required" });
      }

      // Get user's plan to check file size limits
      const subscription = await storage.getActiveSubscriptionForUser(req.userId!);
      if (!subscription) {
        return res.status(403).json({ error: "No active subscription" });
      }

      const plan = await storage.getPlan(subscription.planId);
      if (!plan) {
        return res.status(403).json({ error: "Plan not found" });
      }

      // Parse base64 file and check size
      const base64Data = file.split(',')[1] || file;
      const buffer = Buffer.from(base64Data, 'base64');
      const fileSizeMB = buffer.length / (1024 * 1024);

      // Check against plan limits. A unified `mediaUploadLimit` (>= 0) caps every
      // file type; otherwise fall back to the legacy per-type limits.
      let maxAllowed = 5; // Default
      if (plan.mediaUploadLimit != null && plan.mediaUploadLimit >= 0) {
        maxAllowed = plan.mediaUploadLimit;
      } else if (fileType === "image") {
        maxAllowed = plan.maxImageSizeMB || 5;
      } else if (fileType === "video") {
        maxAllowed = plan.maxVideoSizeMB || 16;
      } else if (fileType === "document") {
        maxAllowed = plan.maxDocumentSizeMB || 10;
      }

      if (fileSizeMB > maxAllowed) {
        return res.status(400).json({ 
          error: `File size (${fileSizeMB.toFixed(2)}MB) exceeds plan limit (${maxAllowed}MB)` 
        });
      }

      // Save locally for backup
      const mimeMatch = file.match(/^data:([^;]+);/);
      const mimeType = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
      
      const extensionMap: Record<string, string> = {
        'image/jpeg': 'jpg',
        'image/jpg': 'jpg',
        'image/png': 'png',
        'image/gif': 'gif',
        'image/webp': 'webp',
        'video/mp4': 'mp4',
        'video/mpeg': 'mpeg',
        'video/quicktime': 'mov',
        'video/x-msvideo': 'avi',
        'application/pdf': 'pdf',
        'application/msword': 'doc',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
        'application/vnd.ms-excel': 'xls',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
      };

      const extension = extensionMap[mimeType] || 'bin';
      const uniqueId = crypto.randomBytes(8).toString('hex');
      const timestamp = Date.now();
      const generatedFileName = `${timestamp}-${uniqueId}.${extension}`;
      
      const uploadsDir = UPLOADS_ROOT;
      if (!fs.existsSync(uploadsDir)) {
        fs.mkdirSync(uploadsDir, { recursive: true });
      }

      const filePath = path.join(uploadsDir, generatedFileName);
      fs.writeFileSync(filePath, buffer);

      // Store upload record
      const mediaId = `local-${uniqueId}`;
      const mediaUpload = await storage.createMediaUpload({
        userId: req.userId!,
        whapiMediaId: mediaId,
        fileName: fileName || generatedFileName,
        fileType: fileType,
        fileSizeMB: Math.round(fileSizeMB),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      });

      console.log(`[Media Upload] Saved ${generatedFileName} (${fileSizeMB.toFixed(2)}MB) for user ${req.userId}`);

      // Return the database ID and original base64 data URL for inline sending
      res.json({ 
        id: mediaUpload.id, // Database record ID for mediaUploadId
        mediaId: mediaId,
        url: file, // Return original base64 data URL for inline sending
        fileName: generatedFileName,
        fileSizeMB: fileSizeMB.toFixed(2),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      });
    } catch (error: any) {
      console.error("Media upload error:", error);
      res.status(500).json({ error: error.message || "Failed to upload media" });
    }
  });

  // ============================================================================
  // SEND TO PHONEBOOK
  // ============================================================================

  // Send messages to all contacts in a phonebook
  app.post("/api/phonebooks/:id/send", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const phonebookId = parseInt(req.params.id);
      const { channelId } = req.body;

      if (!channelId) {
        return res.status(400).json({ error: "Channel ID is required" });
      }

      // Verify phonebook ownership
      const phonebook = await storage.getPhonebook(phonebookId);
      if (!phonebook || phonebook.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Phonebook not found" });
      }

      // Verify channel ownership
      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(403).json({ error: "Channel not found or access denied" });
      }

      // Coexistence channels can only start a conversation with an approved
      // Meta template, so a per-contact free-form message cannot be sent.
      if (channel.provider === "waia") {
        return res.status(400).json({
          error:
            "Per-contact messages need free-form text, which this channel only allows inside a customer's 24-hour window. " +
            "Choose “Use One Message for All” and an approved Meta template instead.",
        });
      }

      // Check for existing running bulk job (only one at a time per user)
      const existingJobs = await storage.getJobsForUser(effectiveUserId);
      const runningJob = existingJobs.find(j => 
        j.type === "BULK" && 
        (j.status === "PROCESSING" || j.status === "QUEUED" || j.status === "PENDING")
      );
      if (runningJob) {
        return res.status(409).json({ 
          error: "You already have a running bulk campaign. Please wait for it to complete or stop it before starting a new one.",
          runningJobId: runningJob.id
        });
      }

      // Get all contacts
      const contacts = await storage.getContactsForPhonebook(phonebookId);
      if (contacts.length === 0) {
        return res.status(400).json({ error: "Phonebook has no contacts" });
      }

      // WhatsApp bulk-messaging timelock: fail early with a specific warning.
      const bulkTimelock = await whapiBulkTimelockBlock(channel);
      if (bulkTimelock) {
        return res.status(429).json(bulkTimelock);
      }

      // Create job
      const job = await storage.createJob({
        userId: effectiveUserId,
        channelId: channelId,
        type: "BULK",
        status: "PENDING",
        total: contacts.length,
        queued: contacts.length,
        pending: 0,
        sent: 0,
        delivered: 0,
        read: 0,
        failed: 0,
        replied: 0,
      });

      // Create messages for each contact
      for (const contact of contacts) {
        // Build buttons array
        const buttons: any[] = [];
        
        if (contact.button1Text) {
          const button: any = {
            type: contact.button1Type || "quick_reply",
            title: contact.button1Text,
            id: contact.button1Id || `btn1_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
          };
          
          if (contact.button1Type === "url" && contact.button1Value) {
            button.url = contact.button1Value;
          } else if (contact.button1Type === "call" && contact.button1Value) {
            button.phone = contact.button1Value;
          }
          
          buttons.push(button);
        }
        
        if (contact.button2Text) {
          const button: any = {
            type: contact.button2Type || "quick_reply",
            title: contact.button2Text,
            id: contact.button2Id || `btn2_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
          };
          
          if (contact.button2Type === "url" && contact.button2Value) {
            button.url = contact.button2Value;
          } else if (contact.button2Type === "call" && contact.button2Value) {
            button.phone = contact.button2Value;
          }
          
          buttons.push(button);
        }
        
        if (contact.button3Text) {
          const button: any = {
            type: contact.button3Type || "quick_reply",
            title: contact.button3Text,
            id: contact.button3Id || `btn3_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
          };
          
          if (contact.button3Type === "url" && contact.button3Value) {
            button.url = contact.button3Value;
          } else if (contact.button3Type === "call" && contact.button3Value) {
            button.phone = contact.button3Value;
          }
          
          buttons.push(button);
        }

        // Create message
        await storage.createMessage({
          jobId: job.id,
          to: contact.phone,
          name: contact.name,
          email: contact.email || null,
          body: contact.body,
          header: contact.header || null,
          footer: contact.footer || null,
          buttons: normalizeButtons(buttons),
          status: "QUEUED",
          messageType: contact.messageType,
          mediaUrl: contact.mediaUrl || null,
        });
      }

      // Start processing the job (trigger processBulkJob)
      processBulkJob(job.id, channel);

      res.json(job);
    } catch (error: any) {
      console.error("Send to phonebook error:", error);
      res.status(500).json({ error: "Failed to send messages" });
    }
  });

  // Send uniform message to all contacts in phonebook
  app.post("/api/phonebooks/:id/send-uniform", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const phonebookId = parseInt(req.params.id);
      const { channelId, header, body, footer, buttons, messageType, mediaUrl, templateId, templateParams, templateMapping } = req.body;

      console.log(`[Send Uniform] Received buttons from frontend:`, JSON.stringify(buttons && Array.isArray(buttons) ? buttons.slice(0, 1) : buttons, null, 2));
      
      if (!channelId) {
        return res.status(400).json({ error: "Channel ID is required" });
      }

      // Verify phonebook ownership
      const phonebook = await storage.getPhonebook(phonebookId);
      if (!phonebook || phonebook.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Phonebook not found" });
      }

      // Verify channel ownership
      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(403).json({ error: "Channel not found or access denied" });
      }

      // Contacts are needed for the WAIA column validation as well as for message
      // creation, so load them once up front.
      const contacts = await storage.getContactsForPhonebook(phonebookId);
      if (contacts.length === 0) {
        return res.status(400).json({ error: "Phonebook has no contacts" });
      }

      // Coexistence channels send an approved Meta template instead of free text.
      const isWaiaChannel = channel.provider === "waia";
      let waiaTemplate: any = null;
      let waiaParams: string[] = [];
      let waiaVariables: number[] = [];
      let waiaMapping: Record<string, TemplateMappingEntry> | null = null;
      let waiaDailyLimit: number | "unlimited" | "unknown" = "unknown";

      if (isWaiaChannel) {
        if (!channel.waiaConnectionId) {
          return res.status(400).json({ error: "This channel is not connected yet. Finish the Meta signup first." });
        }
        if (!templateId) {
          return res.status(400).json({ error: "Select an approved Meta template to send from this channel." });
        }

        const template = await storage.getWaiaTemplate(parseInt(String(templateId)));
        if (!template || template.userId !== effectiveUserId || template.channelId !== channelId) {
          return res.status(404).json({ error: "Template not found" });
        }
        if (template.status !== "APPROVED") {
          return res.status(400).json({ error: "This template is not approved yet. Check its status on the Meta Templates page." });
        }

        waiaVariables = templateVariableIndexes(template.body);
        const submittedMapping = normalizeTemplateMapping(templateMapping);

        if (waiaVariables.length > 0) {
          if (Object.keys(submittedMapping).length > 0) {
            // Bulk mapping: every variable needs either a phonebook column or a
            // static value, and mapped columns must exist on this phonebook.
            const unmapped = waiaVariables.filter((index) => !submittedMapping[String(index)]);
            if (unmapped.length > 0) {
              return res.status(400).json({
                error: `Fill each template variable with a phonebook column or a custom value. Missing: ${unmapped
                  .map((index) => `{{${index}}}`)
                  .join(", ")}.`,
              });
            }

            const columnEntries = waiaVariables
              .map((index) => ({ index, entry: submittedMapping[String(index)] }))
              .filter(({ entry }) => entry.type === "column");

            const availableColumns = collectMappableColumns(phonebook.csvColumns, contacts);
            const unknownColumn = columnEntries.find(
              ({ entry }) => !availableColumns.includes(entry.value)
            );
            if (unknownColumn) {
              return res.status(400).json({
                error: `Column "${unknownColumn.entry.value}" ({{${unknownColumn.index}}}) is not part of this phonebook. Re-import the CSV with that column or choose another one.`,
              });
            }

            // A column that is empty for every contact means the mapping is wrong,
            // not that the campaign is partially empty: fail fast.
            const emptyColumn = columnEntries.find(({ entry }) =>
              contacts.every((contact) => !resolveContactColumn(contact, entry.value))
            );
            if (emptyColumn) {
              return res.status(400).json({
                error: `No contact in this phonebook has a value for "${emptyColumn.entry.value}" ({{${emptyColumn.index}}}). Check the CSV column, map the variable to another one, or type a custom value.`,
              });
            }

            waiaMapping = submittedMapping;
          } else {
            waiaParams = Array.isArray(templateParams) ? templateParams.map(String) : [];
            if (waiaParams.length < waiaVariables.length) {
              return res.status(400).json({
                error: `This template has ${waiaVariables.length} variable(s); map them to phonebook columns or provide a value for each.`,
              });
            }
          }
        }

        // Refuse to start a campaign Meta would hold: `blocked` means the number
        // cannot start conversations at all right now.
        try {
          const cfg = await waia.getWaiaConfig();
          if (cfg.apiKey) {
            const statusResult = await waia.getSendingStatus(cfg, channel.waiaConnectionId);
            const sendingStatus = statusResult?.sendingStatus ?? statusResult;
            waiaDailyLimit = waia.buildMetaHealth(sendingStatus, null).messagingLimit.dailyLimit;
            if (sendingStatus?.canSend === "blocked") {
              return res.status(400).json({
                error:
                  "Meta has paused sending for this number, so the campaign was not started. " +
                  "Resolve the issue in Meta Business Manager, then refresh the Meta status on the Channels page.",
              });
            }
          }
        } catch (healthErr: any) {
          // Health is advisory — never block a campaign because the read failed.
          console.warn("[Send Uniform] Coexistence health read failed:", healthErr?.message);
        }

        waiaTemplate = template;
      } else {
        // Validate media for media message types
        const mediaRequiredTypes = ["image", "image_buttons", "video_buttons", "document"];
        if (mediaRequiredTypes.includes(messageType) && !mediaUrl) {
          return res.status(400).json({ 
            error: `Media file is required for ${messageType} messages. Please upload a file before sending.` 
          });
        }
        if (!body) {
          return res.status(400).json({ error: "Channel ID and message body are required" });
        }
      }

      // Check for existing running bulk job (only one at a time per user)
      const existingJobs = await storage.getJobsForUser(effectiveUserId);
      const runningJob = existingJobs.find(j => 
        j.type === "BULK" && 
        (j.status === "PROCESSING" || j.status === "QUEUED" || j.status === "PENDING")
      );
      if (runningJob) {
        return res.status(409).json({ 
          error: "You already have a running bulk campaign. Please wait for it to complete or stop it before starting a new one.",
          runningJobId: runningJob.id
        });
      }

      // A number on a 250/day tier cannot start more than that many
      // conversations in a day; fail fast instead of burning the batch.
      if (isWaiaChannel && typeof waiaDailyLimit === "number" && contacts.length > waiaDailyLimit) {
        return res.status(400).json({
          error:
            `This number can start ${waiaDailyLimit.toLocaleString("en-US")} conversations per day, ` +
            `but the phonebook has ${contacts.length.toLocaleString("en-US")} contacts. ` +
            "Split the phonebook into smaller batches.",
        });
      }

      // WhatsApp bulk-messaging timelock (WHAPI channels only): fail early with
      // a specific warning instead of letting the batch fail message by message.
      const bulkTimelock = await whapiBulkTimelockBlock(channel);
      if (bulkTimelock) {
        return res.status(429).json(bulkTimelock);
      }

      // Validate and normalize buttons through schema
      let normalizedButtons: any[] = [];
      if (buttons && Array.isArray(buttons)) {
        try {
          normalizedButtons = z.array(buttonSchema).parse(buttons);
          console.log(`[Send Uniform] Buttons normalized via schema:`, JSON.stringify(normalizedButtons, null, 2));
        } catch (error: any) {
          console.error(`[Send Uniform] Button validation error:`, error.message);
          return res.status(400).json({ error: `Invalid button format: ${error.message}` });
        }
      }

      // Resolve each contact's template parameters once. Contacts missing a
      // mapped value become FAILED rows with a clear reason; Meta never receives
      // an empty parameter.
      const waiaPerContact = new Map<number, { params: string[]; error: string | null }>();
      if (isWaiaChannel) {
        for (const contact of contacts) {
          if (waiaMapping) {
            const { params, missing } = buildMappedParams(waiaVariables, waiaMapping, contact);
            waiaPerContact.set(contact.id, {
              params,
              error:
                missing.length > 0
                  ? `No value for ${missing
                      .map((entry) => `"${entry.column}" ({{${entry.index}}})`)
                      .join(", ")} in this contact.`
                  : null,
            });
          } else {
            waiaPerContact.set(contact.id, { params: waiaParams, error: null });
          }
        }
      }
      const waiaFailedCount = Array.from(waiaPerContact.values()).filter((entry) => entry.error).length;
      const queuedCount = isWaiaChannel ? contacts.length - waiaFailedCount : contacts.length;

      // Create job
      const job = await storage.createJob({
        userId: effectiveUserId,
        channelId: channelId,
        type: "BULK",
        status: "PENDING",
        total: contacts.length,
        queued: queuedCount,
        pending: 0,
        sent: 0,
        delivered: 0,
        read: 0,
        failed: waiaFailedCount,
        replied: 0,
        waiaTemplateMapping: isWaiaChannel ? waiaMapping : null,
      });

      // Create messages for each contact with the same message content
      for (const contact of contacts) {
        if (isWaiaChannel) {
          const contactParams = waiaPerContact.get(contact.id)?.params ?? waiaParams;
          await storage.createMessage({
            jobId: job.id,
            to: contact.phone,
            name: contact.name,
            email: contact.email || null,
            body: renderTemplateBody(waiaTemplate.body, contactParams),
            header: null,
            footer: null,
            buttons: [],
            status: waiaPerContact.get(contact.id)?.error ? "FAILED" : "QUEUED",
            messageType: "template",
            mediaUrl: null,
            waiaTemplateId: waiaTemplate.id,
            waiaTemplateParams: contactParams,
            payload: buildWaiaTemplatePayload({
              to: contact.phone,
              name: waiaTemplate.name,
              language: waiaTemplate.language,
              params: contactParams,
            }),
            error: waiaPerContact.get(contact.id)?.error ?? null,
          });
          continue;
        }

        await storage.createMessage({
          jobId: job.id,
          to: contact.phone,
          name: contact.name,
          email: contact.email || null,
          body: body,
          header: header || null,
          footer: footer || null,
          buttons: normalizeButtons(normalizedButtons),
          status: "QUEUED",
          messageType: messageType || "text_buttons",
          mediaUrl: mediaUrl || null,
        });
      }

      // Start processing the job
      processBulkJob(job.id, channel);

      res.json(job);
    } catch (error: any) {
      console.error("Send uniform message error:", error);
      res.status(500).json({ error: "Failed to send messages" });
    }
  });

  // Import contacts from CSV
  app.post("/api/phonebooks/:id/import-csv", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const phonebookId = parseInt(req.params.id);
      const { csvData, phoneColumn, templateId, templateMapping } = req.body;

      if (!csvData || typeof csvData !== 'string') {
        return res.status(400).json({ error: "CSV data is required" });
      }

      // Verify phonebook ownership
      const phonebook = await storage.getPhonebook(phonebookId);
      if (!phonebook || phonebook.userId !== req.userId!) {
        return res.status(404).json({ error: "Phonebook not found" });
      }

      // Check phonebook limit before parsing
      const limit = await getPhonebookLimit(req.userId!);
      const currentContacts = await storage.getContactsForPhonebook(phonebookId);

      // Parse CSV data
      const Papa = await import('papaparse');
      const parsed = Papa.default.parse(csvData, {
        header: true,
        skipEmptyLines: true,
        transformHeader: (header: string) => header.trim().toLowerCase().replace(/\s+/g, '_'),
      });

      const validContacts: any[] = [];
      const invalidRows: { row: number; errors: string[] }[] = [];

      // Header row as parsed (already normalized by transformHeader). The
      // phone-number column is chosen in the import dialog; every other
      // non-standard header is kept per row for template mapping.
      const allHeaderFields: string[] = Array.isArray((parsed as any).meta?.fields)
        ? ((parsed as any).meta.fields as unknown[])
            .map((field) => normalizeColumnName(field))
            .filter(Boolean)
        : [];

      const selectedPhoneColumn = normalizeColumnName(phoneColumn);
      if (selectedPhoneColumn && !allHeaderFields.includes(selectedPhoneColumn)) {
        return res.status(400).json({
          error: `The phone-number column "${selectedPhoneColumn}" is not part of this CSV.`,
        });
      }

      // A template is optional (QR channels don't need one). When one is chosen,
      // its variables must be fully mapped to this CSV's columns or static values.
      let defaultTemplate: any = null;
      let defaultTemplateMapping: Record<string, TemplateMappingEntry> | null = null;

      if (templateId !== undefined && templateId !== null && String(templateId).trim() !== "") {
        const parsedTemplateId = parseInt(String(templateId), 10);
        if (!Number.isFinite(parsedTemplateId)) {
          return res.status(400).json({ error: "Invalid template." });
        }

        defaultTemplate = await storage.getWaiaTemplate(parsedTemplateId);
        if (!defaultTemplate || defaultTemplate.userId !== req.userId!) {
          return res.status(404).json({ error: "Template not found" });
        }

        const variables = templateVariableIndexes(defaultTemplate.body);
        const mapping = normalizeTemplateMapping(templateMapping);

        const unmapped = variables.filter((index) => !mapping[String(index)]);
        if (unmapped.length > 0) {
          return res.status(400).json({
            error: `Map every template variable to a CSV column or a custom value. Missing: ${unmapped
              .map((index) => `{{${index}}}`)
              .join(", ")}.`,
          });
        }

        const unknownColumn = variables
          .map((index) => mapping[String(index)])
          .find(
            (entry) =>
              entry.type === "column" && !allHeaderFields.includes(normalizeColumnName(entry.value))
          );
        if (unknownColumn) {
          return res.status(400).json({
            error: `Column "${unknownColumn.value}" is not part of this CSV. Choose a different column or a custom value.`,
          });
        }

        defaultTemplateMapping = mapping;
      }

      const headerFields: string[] = allHeaderFields.filter(
        (field) => !isStandardCsvColumn(field)
      );

      // Process each row
      parsed.data.forEach((row: any, index: number) => {
        const rowNumber = index + 2; // +2 because index is 0-based and we skip header
        const errors: string[] = [];

        // Validate required fields
        const phoneKey = selectedPhoneColumn || "phone_number";
        const phoneValue = row[phoneKey];
        if (!phoneValue || typeof phoneValue !== 'string' || phoneValue.trim() === '') {
          errors.push(
            selectedPhoneColumn && selectedPhoneColumn !== "phone_number"
              ? `Phone number is required (column "${selectedPhoneColumn}")`
              : "Phone number is required"
          );
        } else {
          const phone = phoneValue.trim();
          // Validate phone length (minimum 8 digits)
          if (phone.length < 8) {
            errors.push("Phone number is too short");
          }
          // Update the row with trimmed phone
          row[phoneKey] = phone;
        }

        const phoneForRow = String(row[phoneKey] ?? "").trim();

        // Name is optional but recommended
        const name = row.name?.trim() || phoneForRow || 'Unknown';

        // Body is optional - use empty string if not provided
        const body = row.body?.trim() || '';

        if (errors.length > 0) {
          invalidRows.push({ row: rowNumber, errors });
        } else {
          // Generate button IDs if not provided
          const button1Id = row.button1_id?.trim() || 
            (row.button1_text ? `btn1_${Date.now()}_${Math.random().toString(36).substr(2, 9)}` : null);
          const button2Id = row.button2_id?.trim() || 
            (row.button2_text ? `btn2_${Date.now()}_${Math.random().toString(36).substr(2, 9)}` : null);
          const button3Id = row.button3_id?.trim() || 
            (row.button3_text ? `btn3_${Date.now()}_${Math.random().toString(36).substr(2, 9)}` : null);

          validContacts.push({
            phonebookId,
            phone: phoneForRow,
            name,
            email: row.email?.trim() || null,
            data: extractCustomColumns(row, selectedPhoneColumn ? [selectedPhoneColumn] : []),
            header: row.header?.trim() || null,
            body,
            footer: row.footer?.trim() || null,
            messageType: 'text_buttons', // Default for CSV import
            mediaUrl: null,
            button1Text: row.button1_text?.trim() || null,
            button1Type: 'quick_reply', // Default type
            button1Value: null,
            button1Id,
            button2Text: row.button2_text?.trim() || null,
            button2Type: 'quick_reply',
            button2Value: null,
            button2Id,
            button3Text: row.button3_text?.trim() || null,
            button3Type: 'quick_reply',
            button3Value: null,
            button3Id,
          });
        }
      });

      // Check phonebook limit and determine how many contacts can be imported
      let contactsToImport = validContacts;
      let limitWarning: string | undefined = undefined;
      let contactsSkipped = 0;

      if (limit !== null) {
        const availableSlots = limit - currentContacts.length;
        
        if (availableSlots <= 0) {
          // No slots available
          return res.status(400).json({ 
            error: `Your phonebook is full. Your plan allows a maximum of ${limit} contacts per phonebook and you currently have ${currentContacts.length} contacts.`
          });
        }
        
        if (validContacts.length > availableSlots) {
          // Trim the import to fit within the limit
          contactsToImport = validContacts.slice(0, availableSlots);
          contactsSkipped = validContacts.length - availableSlots;
          limitWarning = `Your plan allows a maximum of ${limit} contacts per phonebook. You currently have ${currentContacts.length} contacts. Only the first ${availableSlots} contact(s) from your CSV will be imported. ${contactsSkipped} contact(s) will be skipped.`;
          console.log(`[PhonebookLimit] Trimming CSV import: ${validContacts.length} valid rows, only importing ${availableSlots}, skipping ${contactsSkipped}`);
        }
      }

      // Insert contacts in batch (much faster than one-by-one for large imports)
      console.log(`[CSV Import] Starting batch insert of ${contactsToImport.length} contacts`);
      const insertedCount = await storage.createContactsBatch(contactsToImport);
      console.log(`[CSV Import] Batch insert completed: ${insertedCount} contacts inserted`);

      // Remember the extra header names on the phonebook so the Send page can
      // offer them as template-variable sources, even after a re-import.
      const storedColumns = Array.isArray(phonebook.csvColumns)
        ? (phonebook.csvColumns as unknown[]).map((column) => normalizeColumnName(column))
        : [];
      const mergedColumns = [...storedColumns];
      for (const column of headerFields) {
        if (!mergedColumns.includes(column)) mergedColumns.push(column);
      }

      const phonebookUpdates: Record<string, unknown> = {};
      if (mergedColumns.length !== storedColumns.length) {
        phonebookUpdates.csvColumns = mergedColumns;
      }
      if (defaultTemplate) {
        phonebookUpdates.defaultTemplateId = defaultTemplate.id;
        phonebookUpdates.defaultTemplateMapping = defaultTemplateMapping ?? {};
      }
      if (Object.keys(phonebookUpdates).length > 0) {
        await storage.updatePhonebook(phonebookId, phonebookUpdates);
      }

      res.json({
        success: true,
        summary: {
          total: parsed.data.length,
          valid: validContacts.length,
          invalid: invalidRows.length,
          inserted: insertedCount,
          skipped: contactsSkipped,
        },
        columns: [...MAPPABLE_STANDARD_COLUMNS, ...mergedColumns],
        limitWarning,
        invalidRows: invalidRows.length > 0 ? invalidRows : undefined,
      });
    } catch (error: any) {
      console.error("CSV import error:", error);
      res.status(500).json({ error: error.message || "Failed to import CSV" });
    }
  });

  // ============================================================================
  // SUBSCRIBERS
  // ============================================================================

  // Get subscribers for user (paginated)
  app.get("/api/subscribers", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const status = req.query.status as 'subscribed' | 'unsubscribed' | undefined;
      const page = parseInt(req.query.page as string) || 1;
      const pageSize = parseInt(req.query.pageSize as string) || 20;
      
      // Validate status filter if provided
      if (status && status !== 'subscribed' && status !== 'unsubscribed') {
        return res.status(400).json({ error: "Invalid status filter" });
      }

      // Validate pagination parameters
      if (page < 1 || pageSize < 1 || pageSize > 100) {
        return res.status(400).json({ error: "Invalid pagination parameters" });
      }

      const result = await storage.getSubscribersForUser(effectiveUserId, { status, page, pageSize });
      res.json({
        subscribers: result.subscribers,
        total: result.total,
        page,
        pageSize,
        totalPages: Math.ceil(result.total / pageSize),
      });
    } catch (error: any) {
      console.error("Get subscribers error:", error);
      res.status(500).json({ error: "Failed to fetch subscribers" });
    }
  });

  // Update subscriber (edit status)
  app.put("/api/subscribers/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const subscriberId = parseInt(req.params.id);
      
      if (isNaN(subscriberId)) {
        return res.status(400).json({ error: "Invalid subscriber ID" });
      }

      const subscriber = await storage.getSubscriber(subscriberId);

      if (!subscriber || subscriber.userId !== req.userId!) {
        return res.status(404).json({ error: "Subscriber not found" });
      }

      // Validate request body with Zod
      const updateSchema = z.object({
        status: z.enum(["subscribed", "unsubscribed"]),
      });

      const validationResult = updateSchema.safeParse(req.body);
      if (!validationResult.success) {
        return res.status(400).json({ 
          error: "Validation failed", 
          details: validationResult.error.flatten() 
        });
      }

      const { status } = validationResult.data;
      const updated = await storage.updateSubscriber(subscriberId, { status });
      res.json(updated);
    } catch (error: any) {
      console.error("Update subscriber error:", error);
      res.status(500).json({ error: "Failed to update subscriber" });
    }
  });

  // Delete subscriber
  app.delete("/api/subscribers/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const subscriberId = parseInt(req.params.id);
      
      if (isNaN(subscriberId)) {
        return res.status(400).json({ error: "Invalid subscriber ID" });
      }

      const subscriber = await storage.getSubscriber(subscriberId);

      if (!subscriber || subscriber.userId !== req.userId!) {
        return res.status(404).json({ error: "Subscriber not found" });
      }

      await storage.deleteSubscriber(subscriberId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete subscriber error:", error);
      res.status(500).json({ error: "Failed to delete subscriber" });
    }
  });

  // Export subscribers as CSV
  app.get("/api/subscribers/export", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      // Get all subscribers (no pagination for export)
      const result = await storage.getSubscribersForUser(req.userId!, { pageSize: 100000 });
      
      // Generate CSV
      const csvLines = [
        "Name,Phone,Status,Last Updated" // Header
      ];

      for (const sub of result.subscribers) {
        const lastUpdated = sub.lastUpdated ? new Date(sub.lastUpdated).toLocaleString() : "";
        csvLines.push(`"${sub.name}","${sub.phone}","${sub.status}","${lastUpdated}"`);
      }

      const csv = csvLines.join("\n");

      // Set headers for CSV download
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="subscribers-${Date.now()}.csv"`);
      res.send(csv);
    } catch (error: any) {
      console.error("Export subscribers error:", error);
      res.status(500).json({ error: "Failed to export subscribers" });
    }
  });

  // ============================================================================
  // CAPTURE SEQUENCES
  // ============================================================================

  // Get capture sequences for user with captured data
  app.get("/api/capture-sequences", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const sequences = await storage.getCaptureSequencesForUser(effectiveUserId);
      
      // Fetch captured data for each sequence
      const sequencesWithData = await Promise.all(
        sequences.map(async (seq) => {
          const { entries } = await storage.getCapturedDataForSequence(seq.id);
          return {
            ...seq,
            capturedData: entries,
          };
        })
      );
      
      res.json(sequencesWithData);
    } catch (error: any) {
      console.error("Get capture sequences error:", error);
      res.status(500).json({ error: "Failed to fetch capture sequences" });
    }
  });

  // Delete capture sequence and all its data
  app.delete("/api/capture-sequences/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const sequenceId = parseInt(req.params.id);
      if (isNaN(sequenceId)) {
        return res.status(400).json({ error: "Invalid sequence ID" });
      }

      const sequence = await storage.getCaptureSequence(sequenceId);
      if (!sequence) {
        return res.status(404).json({ error: "Sequence not found" });
      }

      // Verify ownership
      const effectiveUserId = getEffectiveUserId(req);
      if (sequence.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      // Delete all captured data for this sequence first
      const capturedEntries = await storage.getCapturedDataForSequence(sequenceId);
      for (const entry of capturedEntries.entries) {
        await storage.deleteCapturedData(entry.id);
      }
      
      // Delete the sequence
      await storage.deleteCaptureSequence(sequenceId);
      
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete capture sequence error:", error);
      res.status(500).json({ error: "Failed to delete sequence" });
    }
  });

  // Delete individual captured data
  app.delete("/api/captured-data/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const dataId = parseInt(req.params.id);
      if (isNaN(dataId)) {
        return res.status(400).json({ error: "Invalid data ID" });
      }

      const data = await storage.getCapturedDataEntry(dataId);
      if (!data) {
        return res.status(404).json({ error: "Data not found" });
      }

      // Verify ownership
      const effectiveUserId = getEffectiveUserId(req);
      if (data.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      await storage.deleteCapturedData(dataId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete captured data error:", error);
      res.status(500).json({ error: "Failed to delete data" });
    }
  });

  // ============================================================================
  // LABEL MANAGEMENT
  // ============================================================================

  // Get user's label settings
  app.get("/api/label-settings", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const user = await storage.getUser(effectiveUserId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }
      
      res.json({
        labelManagementAllowed: user.labelManagementAllowed,
        chatbotLabelId: user.chatbotLabelId,
        chatbotLabelName: user.chatbotLabelName,
        inquiryLabelId: user.inquiryLabelId,
        inquiryLabelName: user.inquiryLabelName,
      });
    } catch (error: any) {
      console.error("Get label settings error:", error);
      res.status(500).json({ error: "Failed to fetch label settings" });
    }
  });

  // Update user's label settings
  app.post("/api/label-settings", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { chatbotLabelName, inquiryLabelName } = req.body;
      
      const updateData: any = {};
      if (chatbotLabelName) updateData.chatbotLabelName = chatbotLabelName;
      if (inquiryLabelName) updateData.inquiryLabelName = inquiryLabelName;
      
      const updated = await storage.updateUser(effectiveUserId, updateData);
      if (!updated) {
        return res.status(404).json({ error: "User not found" });
      }
      
      res.json({
        success: true,
        chatbotLabelName: updated.chatbotLabelName,
        inquiryLabelName: updated.inquiryLabelName,
      });
    } catch (error: any) {
      console.error("Update label settings error:", error);
      res.status(500).json({ error: "Failed to update label settings" });
    }
  });

  // Sync labels with WhatsApp (create if not exists)
  app.post("/api/label-settings/sync", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      console.log(`[Label Sync] Starting sync for user ${effectiveUserId}`);
      
      const user = await storage.getUser(effectiveUserId);
      if (!user) {
        console.log(`[Label Sync] User ${effectiveUserId} not found`);
        return res.status(404).json({ error: "User not found" });
      }
      
      console.log(`[Label Sync] User ${effectiveUserId} labelManagementAllowed: ${user.labelManagementAllowed}`);
      
      if (!user.labelManagementAllowed) {
        return res.status(403).json({ error: "Label management is disabled for your account" });
      }
      
      // Get an active channel with token for this user
      const userChannels = await storage.getChannelsForUser(effectiveUserId);
      console.log(`[Label Sync] Found ${userChannels.length} channels for user ${effectiveUserId}`);
      
      const activeChannel = userChannels.find(c => c.authStatus === "AUTHORIZED" && c.whapiChannelToken);
      
      if (!activeChannel?.whapiChannelToken) {
        console.log(`[Label Sync] No active authorized channel with token found`);
        return res.status(400).json({ error: "No active WhatsApp channel found. Please authorize a channel first." });
      }
      
      console.log(`[Label Sync] Using channel ${activeChannel.id} with phone ${activeChannel.phone}`);
      console.log(`[Label Sync] Label names - Chatbot: "${user.chatbotLabelName || 'Chatbot'}", Inquiry: "${user.inquiryLabelName || 'Inquiries'}"`);
      
      // Initialize labels using WHAPI
      const { initializeUserLabels } = await import("./whapi");
      const { chatbotLabelId, inquiryLabelId } = await initializeUserLabels(
        activeChannel.whapiChannelToken,
        user.chatbotLabelName,
        user.inquiryLabelName,
        { userId: effectiveUserId, channelId: activeChannel.id }
      );
      
      console.log(`[Label Sync] WHAPI returned - chatbotLabelId: ${chatbotLabelId}, inquiryLabelId: ${inquiryLabelId}`);
      
      // Save the label IDs to user
      await storage.updateUser(effectiveUserId, {
        chatbotLabelId,
        inquiryLabelId,
      });
      
      console.log(`[Label Sync] Saved label IDs to user ${effectiveUserId}`);
      
      res.json({
        success: true,
        chatbotLabelId,
        inquiryLabelId,
        message: "Labels synced successfully with WhatsApp",
      });
    } catch (error: any) {
      console.error("[Label Sync] Error:", error);
      res.status(500).json({ error: "Failed to sync labels" });
    }
  });

  // Get available labels from WhatsApp
  app.get("/api/label-settings/labels", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      
      // Get an active channel with token for this user
      const userChannels = await storage.getChannelsForUser(effectiveUserId);
      const activeChannel = userChannels.find(c => c.authStatus === "AUTHORIZED" && c.whapiChannelToken);
      
      if (!activeChannel?.whapiChannelToken) {
        return res.status(400).json({ error: "No active WhatsApp channel found" });
      }
      
      const { getLabels } = await import("./whapi");
      const labels = await getLabels(activeChannel.whapiChannelToken);
      
      res.json(labels);
    } catch (error: any) {
      console.error("Get WhatsApp labels error:", error);
      res.status(500).json({ error: "Failed to fetch labels" });
    }
  });

  // Get label operation logs for user
  app.get("/api/label-logs", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { operation, status, limit } = req.query;
      
      const logs = await storage.getLabelLogs({
        userId: effectiveUserId,
        operation: operation as string | undefined,
        status: status as string | undefined,
        limit: limit ? parseInt(limit as string, 10) : 100,
      });
      
      res.json(logs);
    } catch (error: any) {
      console.error("Get label logs error:", error);
      res.status(500).json({ error: "Failed to fetch label logs" });
    }
  });

  // ============================================================================
  // BOOKING SCHEDULER
  // ============================================================================

  // --- Services (groups of departments) ---
  app.get("/api/booking/services", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const services = await storage.getBookingServicesForUser(effectiveUserId);
      res.json(services);
    } catch (error: any) {
      console.error("Get services error:", error);
      res.status(500).json({ error: "Failed to fetch services" });
    }
  });

  app.post("/api/booking/services", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { name, description, slotLabels } = req.body;
      
      if (!name || typeof name !== "string" || name.trim().length === 0) {
        return res.status(400).json({ error: "Service name is required" });
      }

      // Validate slotLabels if provided - must be array of strings
      let validatedSlotLabels: string[] | null = null;
      if (slotLabels && Array.isArray(slotLabels) && slotLabels.length > 0) {
        validatedSlotLabels = slotLabels.map((label: any) => String(label || '').trim()).filter(Boolean);
        if (validatedSlotLabels.length === 0) validatedSlotLabels = null;
      }

      const service = await storage.createBookingService({
        userId: effectiveUserId,
        name: name.trim(),
        description: description || null,
        slotLabels: validatedSlotLabels,
      });
      res.json(service);
    } catch (error: any) {
      console.error("Create service error:", error);
      res.status(500).json({ error: "Failed to create service" });
    }
  });

  app.put("/api/booking/services/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const serviceId = parseInt(req.params.id);
      if (isNaN(serviceId)) return res.status(400).json({ error: "Invalid ID" });

      const service = await storage.getBookingService(serviceId);
      if (!service) return res.status(404).json({ error: "Service not found" });
      if (service.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Access denied" });
      }

      const updated = await storage.updateBookingService(serviceId, req.body);
      res.json(updated);
    } catch (error: any) {
      console.error("Update service error:", error);
      res.status(500).json({ error: "Failed to update service" });
    }
  });

  app.delete("/api/booking/services/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const serviceId = parseInt(req.params.id);
      if (isNaN(serviceId)) return res.status(400).json({ error: "Invalid ID" });

      const service = await storage.getBookingService(serviceId);
      if (!service) return res.status(404).json({ error: "Service not found" });
      if (service.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Access denied" });
      }

      await storage.deleteBookingService(serviceId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete service error:", error);
      res.status(500).json({ error: "Failed to delete service" });
    }
  });

  // Get departments for a specific service
  app.get("/api/booking/services/:serviceId/departments", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const serviceId = parseInt(req.params.serviceId);
      if (isNaN(serviceId)) return res.status(400).json({ error: "Invalid service ID" });

      const effectiveUserId = getEffectiveUserId(req);
      const service = await storage.getBookingService(serviceId);
      if (!service || service.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Service not found" });
      }

      const departments = await storage.getBookingDepartmentsForService(serviceId);
      res.json(departments);
    } catch (error: any) {
      console.error("Get departments for service error:", error);
      res.status(500).json({ error: "Failed to fetch services" });
    }
  });

  // --- Departments ---
  app.get("/api/booking/departments", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const departments = await storage.getBookingDepartmentsForUser(effectiveUserId);
      res.json(departments);
    } catch (error: any) {
      console.error("Get departments error:", error);
      res.status(500).json({ error: "Failed to fetch services" });
    }
  });

  app.post("/api/booking/departments", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { name, description, serviceId } = req.body;
      
      if (!name || typeof name !== "string" || name.trim().length === 0) {
        return res.status(400).json({ error: "Service name is required" });
      }

      // Validate serviceId if provided
      if (serviceId) {
        const service = await storage.getBookingService(serviceId);
        if (!service || service.userId !== effectiveUserId) {
          return res.status(400).json({ error: "Invalid service ID" });
        }
      }

      const department = await storage.createBookingDepartment({
        userId: effectiveUserId,
        name: name.trim(),
        description: description || null,
        serviceId: serviceId || null,
      });
      res.json(department);
    } catch (error: any) {
      console.error("Create department error:", error);
      res.status(500).json({ error: "Failed to create service" });
    }
  });

  app.put("/api/booking/departments/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const deptId = parseInt(req.params.id);
      if (isNaN(deptId)) return res.status(400).json({ error: "Invalid ID" });

      const dept = await storage.getBookingDepartment(deptId);
      if (!dept) return res.status(404).json({ error: "Service not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (dept.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      const updated = await storage.updateBookingDepartment(deptId, req.body);
      res.json(updated);
    } catch (error: any) {
      console.error("Update department error:", error);
      res.status(500).json({ error: "Failed to update service" });
    }
  });

  app.delete("/api/booking/departments/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const deptId = parseInt(req.params.id);
      if (isNaN(deptId)) return res.status(400).json({ error: "Invalid ID" });

      const dept = await storage.getBookingDepartment(deptId);
      if (!dept) return res.status(404).json({ error: "Service not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (dept.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      await storage.deleteBookingDepartment(deptId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete department error:", error);
      res.status(500).json({ error: "Failed to delete service" });
    }
  });

  // --- Staff ---
  app.get("/api/booking/departments/:deptId/staff", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const deptId = parseInt(req.params.deptId);
      if (isNaN(deptId)) return res.status(400).json({ error: "Invalid service ID" });

      const dept = await storage.getBookingDepartment(deptId);
      if (!dept) return res.status(404).json({ error: "Service not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (dept.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      const staff = await storage.getBookingStaffForDepartment(deptId);
      res.json(staff);
    } catch (error: any) {
      console.error("Get staff error:", error);
      res.status(500).json({ error: "Failed to fetch providers" });
    }
  });

  app.get("/api/booking/staff", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const staff = await storage.getBookingStaffForUser(effectiveUserId);
      res.json(staff);
    } catch (error: any) {
      console.error("Get all staff error:", error);
      res.status(500).json({ error: "Failed to fetch providers" });
    }
  });

  const createBookingStaffHandler = async (req: AuthRequest, res: Response) => {
    try {
      const deptId = parseInt(String(req.params.deptId ?? req.body?.departmentId));
      if (isNaN(deptId)) return res.status(400).json({ error: "Invalid service ID" });

      const dept = await storage.getBookingDepartment(deptId);
      if (!dept) return res.status(404).json({ error: "Service not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (dept.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      const { name, description, phone, email } = req.body;
      if (!name || typeof name !== "string" || name.trim().length === 0) {
        return res.status(400).json({ error: "Provider name is required" });
      }

      const staff = await storage.createBookingStaff({
        userId: effectiveUserId,
        departmentId: deptId,
        name: name.trim(),
        description: typeof description === "string" ? description.trim() || null : null,
        phone: phone || null,
        email: email || null,
      });
      res.json(staff);
    } catch (error: any) {
      console.error("Create staff error:", error);
      res.status(500).json({ error: "Failed to create provider" });
    }
  };

  app.post("/api/booking/departments/:deptId/staff", requireAuth, createBookingStaffHandler);
  app.post("/api/booking/staff", requireAuth, createBookingStaffHandler);

  const updateBookingStaffHandler = async (req: AuthRequest, res: Response) => {
    try {
      const staffId = parseInt(req.params.id);
      if (isNaN(staffId)) return res.status(400).json({ error: "Invalid ID" });

      const staff = await storage.getBookingStaff(staffId);
      if (!staff) return res.status(404).json({ error: "Provider not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (staff.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      const { name, description, phone, email, isActive } = req.body;
      const updates: Partial<schema.BookingStaff> = {};
      if (name !== undefined) {
        if (typeof name !== "string" || name.trim().length === 0) {
          return res.status(400).json({ error: "Provider name is required" });
        }
        updates.name = name.trim();
      }
      if (description !== undefined) {
        updates.description = typeof description === "string" ? description.trim() || null : null;
      }
      if (phone !== undefined) {
        updates.phone = typeof phone === "string" && phone.trim() ? phone.trim() : null;
      }
      if (email !== undefined) {
        updates.email = typeof email === "string" && email.trim() ? email.trim() : null;
      }
      if (isActive !== undefined) {
        updates.isActive = Boolean(isActive);
      }
      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: "No fields to update" });
      }

      const updated = await storage.updateBookingStaff(staffId, updates);
      res.json(updated);
    } catch (error: any) {
      console.error("Update staff error:", error);
      res.status(500).json({ error: "Failed to update provider" });
    }
  };

  app.put("/api/booking/staff/:id", requireAuth, updateBookingStaffHandler);
  app.patch("/api/booking/staff/:id", requireAuth, updateBookingStaffHandler);

  app.delete("/api/booking/staff/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const staffId = parseInt(req.params.id);
      if (isNaN(staffId)) return res.status(400).json({ error: "Invalid ID" });

      const staff = await storage.getBookingStaff(staffId);
      if (!staff) return res.status(404).json({ error: "Provider not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (staff.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      await storage.deleteBookingStaff(staffId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete staff error:", error);
      res.status(500).json({ error: "Failed to delete provider" });
    }
  });

  // --- Slots ---
  app.get("/api/booking/staff/:staffId/slots", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const staffId = parseInt(req.params.staffId);
      if (isNaN(staffId)) return res.status(400).json({ error: "Invalid provider ID" });

      const staff = await storage.getBookingStaff(staffId);
      if (!staff) return res.status(404).json({ error: "Provider not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (staff.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      const slots = await storage.getBookingStaffSlots(staffId);
      res.json(slots);
    } catch (error: any) {
      console.error("Get slots error:", error);
      res.status(500).json({ error: "Failed to fetch slots" });
    }
  });

  app.post("/api/booking/staff/:staffId/slots", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const staffId = parseInt(req.params.staffId);
      if (isNaN(staffId)) return res.status(400).json({ error: "Invalid provider ID" });

      const staff = await storage.getBookingStaff(staffId);
      if (!staff) return res.status(404).json({ error: "Provider not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (staff.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      const { dayOfWeek, startTime, endTime, slotDuration, capacity } = req.body;

      if (dayOfWeek === undefined || dayOfWeek < 0 || dayOfWeek > 6) {
        return res.status(400).json({ error: "Invalid day of week (0-6)" });
      }
      if (!startTime || !endTime) {
        return res.status(400).json({ error: "Start time and end time are required" });
      }

      const slot = await storage.createBookingStaffSlot({
        staffId,
        dayOfWeek,
        startTime,
        endTime,
        slotDuration: slotDuration || 30,
        capacity: capacity || 1,
      });
      res.json(slot);
    } catch (error: any) {
      console.error("Create slot error:", error);
      res.status(500).json({ error: "Failed to create slot" });
    }
  });

  app.put("/api/booking/slots/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const slotId = parseInt(req.params.id);
      if (isNaN(slotId)) return res.status(400).json({ error: "Invalid ID" });

      const slot = await storage.getBookingStaffSlot(slotId);
      if (!slot) return res.status(404).json({ error: "Slot not found" });

      const staff = await storage.getBookingStaff(slot.staffId);
      if (!staff) return res.status(404).json({ error: "Provider not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (staff.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      const updated = await storage.updateBookingStaffSlot(slotId, req.body);
      res.json(updated);
    } catch (error: any) {
      console.error("Update slot error:", error);
      res.status(500).json({ error: "Failed to update slot" });
    }
  });

  app.delete("/api/booking/slots/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const slotId = parseInt(req.params.id);
      if (isNaN(slotId)) return res.status(400).json({ error: "Invalid ID" });

      const slot = await storage.getBookingStaffSlot(slotId);
      if (!slot) return res.status(404).json({ error: "Slot not found" });

      const staff = await storage.getBookingStaff(slot.staffId);
      if (!staff) return res.status(404).json({ error: "Provider not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (staff.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      await storage.deleteBookingStaffSlot(slotId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete slot error:", error);
      res.status(500).json({ error: "Failed to delete slot" });
    }
  });

  // --- CSV Import for Booking Data ---
  // Day name mappings - supports English, Arabic, and numeric (0-6)
  const dayNameToNumber: Record<string, number> = {
    // English full names
    'sunday': 0, 'monday': 1, 'tuesday': 2, 'wednesday': 3,
    'thursday': 4, 'friday': 5, 'saturday': 6,
    // English short names
    'sun': 0, 'mon': 1, 'tue': 2, 'wed': 3, 'thu': 4, 'fri': 5, 'sat': 6,
    // Arabic day names
    'الأحد': 0, 'الاثنين': 1, 'الثلاثاء': 2, 'الأربعاء': 3,
    'الخميس': 4, 'الجمعة': 5, 'السبت': 6,
    // Arabic short/alternate forms
    'احد': 0, 'اثنين': 1, 'ثلاثاء': 2, 'اربعاء': 3,
    'خميس': 4, 'جمعة': 5, 'سبت': 6,
  };

  app.post("/api/booking/import/departments", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { rows, serviceId } = req.body;

      if (!Array.isArray(rows) || rows.length === 0) {
        return res.status(400).json({ error: "No data to import" });
      }

      const created: any[] = [];
      const errors: string[] = [];

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const name = (row.name || '').toString().trim();
        const description = (row.description || '').toString().trim();

        if (!name) {
          errors.push(`Row ${i + 1}: Service name is required`);
          continue;
        }

        try {
          const dept = await storage.createBookingDepartment({
            userId: effectiveUserId,
            name,
            description: description || null,
            serviceId: serviceId || null,
          });
          created.push(dept);
        } catch (err: any) {
          errors.push(`Row ${i + 1}: Failed to create service "${name}"`);
        }
      }

      res.json({ imported: created.length, errors });
    } catch (error: any) {
      console.error("Import departments error:", error);
      res.status(500).json({ error: "Failed to import services" });
    }
  });

  app.post("/api/booking/import/staff", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { rows, departmentId } = req.body;

      if (!departmentId) {
        return res.status(400).json({ error: "Service ID is required" });
      }

      const dept = await storage.getBookingDepartment(departmentId);
      if (!dept) return res.status(404).json({ error: "Service not found" });
      if (dept.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      if (!Array.isArray(rows) || rows.length === 0) {
        return res.status(400).json({ error: "No data to import" });
      }

      const created: any[] = [];
      const errors: string[] = [];

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const name = (row.name || '').toString().trim();
        const description = (row.description || '').toString().trim();
        const phone = (row.phone || '').toString().trim();
        const email = (row.email || '').toString().trim();

        if (!name) {
          errors.push(`Row ${i + 1}: Provider name is required`);
          continue;
        }

        try {
          const staff = await storage.createBookingStaff({
            userId: effectiveUserId,
            departmentId,
            name,
            description: description || null,
            phone: phone || null,
            email: email || null,
          });
          created.push(staff);
        } catch (err: any) {
          errors.push(`Row ${i + 1}: Failed to create provider "${name}"`);
        }
      }

      res.json({ imported: created.length, errors });
    } catch (error: any) {
      console.error("Import staff error:", error);
      res.status(500).json({ error: "Failed to import providers" });
    }
  });

  app.post("/api/booking/import/slots", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { rows, staffId } = req.body;

      if (!staffId) {
        return res.status(400).json({ error: "Provider ID is required" });
      }

      const staff = await storage.getBookingStaff(staffId);
      if (!staff) return res.status(404).json({ error: "Provider not found" });
      if (staff.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      if (!Array.isArray(rows) || rows.length === 0) {
        return res.status(400).json({ error: "No data to import" });
      }

      const created: any[] = [];
      const errors: string[] = [];

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        let dayOfWeek = row.day ?? row.dayOfWeek ?? row.dayofweek;
        const startTime = (row.starttime || '').toString().trim();
        const endTime = (row.endtime || '').toString().trim();
        const slotDuration = parseInt(row.slotduration || '30');
        const capacity = parseInt(row.capacity || '1');

        if (typeof dayOfWeek === 'string') {
          const trimmedDay = dayOfWeek.trim();
          const lowerDay = trimmedDay.toLowerCase();
          // Check both original (for Arabic) and lowercase (for English)
          if (dayNameToNumber[trimmedDay] !== undefined) {
            dayOfWeek = dayNameToNumber[trimmedDay];
          } else if (dayNameToNumber[lowerDay] !== undefined) {
            dayOfWeek = dayNameToNumber[lowerDay];
          } else {
            dayOfWeek = parseInt(trimmedDay);
          }
        }

        if (isNaN(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
          errors.push(`Row ${i + 1}: Invalid day of week`);
          continue;
        }

        if (!startTime || !endTime) {
          errors.push(`Row ${i + 1}: Start time and end time are required`);
          continue;
        }

        try {
          const slot = await storage.createBookingStaffSlot({
            staffId,
            dayOfWeek,
            startTime,
            endTime,
            slotDuration: isNaN(slotDuration) ? 30 : slotDuration,
            capacity: isNaN(capacity) ? 1 : capacity,
          });
          created.push(slot);
        } catch (err: any) {
          errors.push(`Row ${i + 1}: Failed to create slot`);
        }
      }

      res.json({ imported: created.length, errors });
    } catch (error: any) {
      console.error("Import slots error:", error);
      res.status(500).json({ error: "Failed to import slots" });
    }
  });

  // --- Grouped CSV/JSON Import (Service Groups + Services + Providers + Time Slots in one file) ---
  app.post("/api/booking/import/all", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      let data;
      try {
        data = normalizeGroupedImport(req.body);
      } catch (err: any) {
        return res.status(400).json({ error: err?.message || "Invalid import data" });
      }

      const {
        serviceGroups: groupRows,
        services: serviceRows,
        providers: providerRows,
        timeSlots: slotRows,
        timeSlotLabels: labelRows,
      } = data;
      if (
        groupRows.length + serviceRows.length + providerRows.length + slotRows.length + labelRows.length === 0
      ) {
        return res.status(400).json({ error: "No data to import" });
      }

      const errors: string[] = [];

      // Service Groups (booking_services) are created first. Existing groups
      // are reused by name (case-insensitive); a service referencing a group
      // that is neither listed nor known automatically creates that group.
      const existingGroups = await storage.getBookingServicesForUser(effectiveUserId);
      const groupByName = new Map(existingGroups.map((group) => [normalizeImportMatchKey(group.name), group.id]));
      let defaultGroupId: number | null = null;
      const requestedGroupId = Number((req.body as any)?.serviceId);
      if (Number.isInteger(requestedGroupId)) {
        const match = existingGroups.find((group) => group.id === requestedGroupId);
        if (match) defaultGroupId = match.id;
      }

      const createdGroups: schema.BookingService[] = [];
      const createdServices: schema.BookingDepartment[] = [];
      const createdProviders: schema.BookingStaff[] = [];
      const createdSlots: schema.BookingStaffSlot[] = [];
      const serviceByIndex = new Map<number, schema.BookingDepartment>();
      const serviceByName = new Map<string, schema.BookingDepartment>();
      const providerByIndex = new Map<number, schema.BookingStaff>();
      const providerByName = new Map<string, schema.BookingStaff>();

      const ensureGroup = async (rawName: string, description?: string): Promise<number> => {
        const name = rawName.trim();
        const key = normalizeImportMatchKey(name);
        if (!key) throw new Error("Service group name is required");
        const existingId = groupByName.get(key);
        if (existingId !== undefined) return existingId;
        const created = await storage.createBookingService({
          userId: effectiveUserId,
          name,
          description,
        });
        createdGroups.push(created);
        groupByName.set(key, created.id);
        return created.id;
      };

      // 1. Service Groups (booking_services)
      for (let i = 0; i < groupRows.length; i++) {
        const row = groupRows[i];
        const name = (row.name || "").toString().trim();
        if (!name) {
          errors.push(`Service group ${i + 1}: Service group name is required`);
          continue;
        }
        try {
          await ensureGroup(name, row.description);
        } catch {
          errors.push(`Service group ${i + 1}: Failed to create service group "${name}"`);
        }
      }

      // 1b. Custom time-slot labels (day -> label) for service groups are applied
      // after services below so every group referenced by this import exists.

      // 2. Services (booking departments), linked to their service group by name
      for (let i = 0; i < serviceRows.length; i++) {
        const row = serviceRows[i];
        const name = (row.name || "").toString().trim();
        if (!name) {
          errors.push(`Service ${i + 1}: Service name is required`);
          continue;
        }

        const groupRef = row.serviceGroup?.trim();
        let groupId: number | null = defaultGroupId;
        if (groupRef) {
          try {
            groupId = await ensureGroup(groupRef);
          } catch {
            errors.push(`Service ${i + 1}: Failed to create service group "${groupRef}"`);
            continue;
          }
        }
        if (groupId === null) {
          errors.push(`Service ${i + 1}: Service group is required`);
          continue;
        }

        try {
          const dept = await storage.createBookingDepartment({
            userId: effectiveUserId,
            name,
            description: row.description,
            serviceId: groupId,
          });
          createdServices.push(dept);
          serviceByIndex.set(i, dept);
          const key = normalizeImportMatchKey(name);
          if (!serviceByName.has(key)) serviceByName.set(key, dept);
        } catch {
          errors.push(`Service ${i + 1}: Failed to create service "${name}"`);
        }
      }

      // 2b. Custom time-slot labels (day -> label) for service groups.
      // Distinct Service Group names referenced anywhere in this import. Label
      // rows that omit `serviceGroup` belong to the single group the import
      // itself defines/references (e.g. a fresh 4-level import with no Service
      // Group selected in the UI). Otherwise they fall back to the explicitly
      // selected group (`serviceId`), then to the user's only existing group.
      const importedGroupNames: string[] = [];
      const importedGroupNameKeys = new Set<string>();
      const collectImportedGroupName = (raw: unknown) => {
        const name = (raw ?? "").toString().trim();
        const key = normalizeImportMatchKey(name);
        if (!key || importedGroupNameKeys.has(key)) return;
        importedGroupNameKeys.add(key);
        importedGroupNames.push(name);
      };
      for (const row of groupRows) collectImportedGroupName(row.name);
      for (const row of serviceRows) collectImportedGroupName(row.serviceGroup);
      for (const row of labelRows) collectImportedGroupName(row.serviceGroup);

      const labelsByGroup = new Map<number, Map<number, string>>();
      for (let i = 0; i < labelRows.length; i++) {
        const row = labelRows[i];
        const label = (row.name || "").toString().trim();
        if (!label) {
          errors.push(`Time slot label ${i + 1}: Label is required`);
          continue;
        }
        const dayOfWeek = resolveTimeSlotLabelDay(row);
        if (dayOfWeek === null) {
          errors.push(
            `Time slot label ${i + 1}: Invalid day of week (put the weekday in day or name, e.g. "Saturday" or "السبت")`,
          );
          continue;
        }

        const target = resolveTimeSlotLabelGroupTarget({
          rowGroupName: row.serviceGroup,
          importedGroupNames,
          hasSelectedGroup: defaultGroupId !== null,
          existingGroupCount: existingGroups.length,
        });
        if (target.kind === "error") {
          errors.push(`Time slot label ${i + 1}: ${target.message}`);
          continue;
        }
        let groupId: number | null;
        if (target.kind === "row" || target.kind === "imported") {
          try {
            groupId = await ensureGroup(target.groupName);
          } catch {
            errors.push(`Time slot label ${i + 1}: Failed to create service group "${target.groupName}"`);
            continue;
          }
        } else if (target.kind === "selected") {
          groupId = defaultGroupId;
        } else {
          groupId = existingGroups.length === 1 ? existingGroups[0].id : null;
        }
        if (groupId === null) {
          errors.push(`Time slot label ${i + 1}: Service group is required`);
          continue;
        }

        let dayLabels = labelsByGroup.get(groupId);
        if (!dayLabels) {
          dayLabels = new Map<number, string>();
          labelsByGroup.set(groupId, dayLabels);
        }
        dayLabels.set(dayOfWeek, label);
      }

      let appliedTimeSlotLabels = 0;
      for (const [groupId, dayLabels] of Array.from(labelsByGroup.entries())) {
        const group = await storage.getBookingService(groupId);
        if (!group) {
          errors.push(`Time slot labels: Service group ${groupId} was not found`);
          continue;
        }
        const slotLabels = Array.from({ length: 7 }, (_, day) => {
          const existing = group.slotLabels?.[day];
          return typeof existing === "string" && existing.trim()
            ? existing.trim()
            : DEFAULT_DAY_NAMES[day];
        });
        for (const [day, label] of Array.from(dayLabels.entries())) {
          slotLabels[day] = label;
        }
        try {
          await storage.updateBookingService(groupId, { slotLabels });
          appliedTimeSlotLabels += dayLabels.size;
        } catch {
          errors.push(`Time slot labels: Failed to update service group "${group.name}"`);
        }
      }

      // Existing services can be referenced by name when a file adds providers
      // to already-configured services.
      let existingServices: schema.BookingDepartment[] | null = null;
      const findExistingService = async (name: string) => {
        if (!existingServices) {
          existingServices = await storage.getBookingDepartmentsForUser(effectiveUserId);
        }
        const wanted = normalizeImportMatchKey(name);
        return existingServices.find((dept) => normalizeImportMatchKey(dept.name) === wanted);
      };

      // 3. Providers (booking staff) — must reference an existing service by name
      for (let i = 0; i < providerRows.length; i++) {
        const row = providerRows[i];
        const name = (row.name || "").toString().trim();
        if (!name) {
          errors.push(`Provider ${i + 1}: Provider name is required`);
          continue;
        }

        let dept: schema.BookingDepartment | undefined;
        if (row.serviceIndex !== undefined) {
          dept = serviceByIndex.get(row.serviceIndex);
          if (!dept) {
            errors.push(`Provider ${i + 1}: Service at index ${row.serviceIndex} was not found`);
            continue;
          }
        } else if (row.service && row.service.trim()) {
          const key = normalizeImportMatchKey(row.service.trim());
          dept = serviceByName.get(key) ?? (await findExistingService(key));
          if (!dept) {
            errors.push(`Provider ${i + 1}: Service "${row.service.trim()}" was not found`);
            continue;
          }
        } else {
          errors.push(`Provider ${i + 1}: Service is required`);
          continue;
        }

        try {
          const staff = await storage.createBookingStaff({
            userId: effectiveUserId,
            departmentId: dept.id,
            name,
            description: row.description,
            phone: row.phone,
            email: row.email,
          });
          createdProviders.push(staff);
          providerByIndex.set(i, staff);
          const key = normalizeImportMatchKey(name);
          if (!providerByName.has(key)) providerByName.set(key, staff);
        } catch {
          errors.push(`Provider ${i + 1}: Failed to create provider "${name}"`);
        }
      }

      // Existing providers can be referenced by name when a file adds slots
      // to already-configured providers.
      let existingStaff: schema.BookingStaff[] | null = null;
      const findExistingProvider = async (name: string) => {
        if (!existingStaff) existingStaff = await storage.getBookingStaffForUser(effectiveUserId);
        const wanted = normalizeImportMatchKey(name);
        return existingStaff.find((member) => normalizeImportMatchKey(member.name) === wanted);
      };

      // 4. Time slots — must reference an existing provider by name
      for (let i = 0; i < slotRows.length; i++) {
        const row = slotRows[i];
        const startTime = (row.startTime || "").toString().trim();
        const endTime = (row.endTime || "").toString().trim();
        if (!startTime || !endTime) {
          errors.push(`Time slot ${i + 1}: Start time and end time are required`);
          continue;
        }

        let staff: schema.BookingStaff | undefined;
        if (row.providerIndex !== undefined) {
          staff = providerByIndex.get(row.providerIndex);
          if (!staff) {
            errors.push(`Time slot ${i + 1}: Provider at index ${row.providerIndex} was not found`);
            continue;
          }
        } else if (row.provider && row.provider.trim()) {
          const key = normalizeImportMatchKey(row.provider.trim());
          staff = providerByName.get(key) ?? (await findExistingProvider(key));
          if (!staff) {
            errors.push(`Time slot ${i + 1}: Provider "${row.provider.trim()}" was not found`);
            continue;
          }
        } else {
          errors.push(`Time slot ${i + 1}: Provider is required`);
          continue;
        }

        let dayOfWeek: number | null =
          row.dayOfWeek !== undefined ? row.dayOfWeek : parseDayOfWeek(row.day);
        if (dayOfWeek === null) {
          const dept = await storage.getBookingDepartment(staff.departmentId);
          if (dept?.serviceId) {
            const group = await storage.getBookingService(dept.serviceId);
            dayOfWeek = findTimeSlotLabelDay(row.day, group?.slotLabels);
          }
        }
        if (dayOfWeek === null) {
          errors.push(`Time slot ${i + 1}: Invalid day of week`);
          continue;
        }

        const slotDuration = parseInt(String(row.duration ?? "30"), 10);
        const capacity = parseInt(String(row.capacity ?? "1"), 10);
        try {
          const slot = await storage.createBookingStaffSlot({
            staffId: staff.id,
            dayOfWeek,
            startTime,
            endTime,
            slotDuration: Number.isNaN(slotDuration) ? 30 : slotDuration,
            capacity: Number.isNaN(capacity) ? 1 : capacity,
          });
          createdSlots.push(slot);
        } catch {
          errors.push(`Time slot ${i + 1}: Failed to create time slot`);
        }
      }

      console.log(
        `[ImportAll] user=${effectiveUserId}` +
          ` rows=${groupRows.length}/${serviceRows.length}/${providerRows.length}/${slotRows.length}/${labelRows.length}` +
          ` created=${createdGroups.length}/${createdServices.length}/${createdProviders.length}/${createdSlots.length}` +
          ` labelsApplied=${appliedTimeSlotLabels} errors=${errors.length}`,
      );

      res.json({
        imported: {
          serviceGroups: createdGroups.length,
          services: createdServices.length,
          providers: createdProviders.length,
          timeSlots: createdSlots.length,
          timeSlotLabels: appliedTimeSlotLabels,
        },
        errors,
      });
    } catch (error: any) {
      console.error("Import all error:", error);
      res.status(500).json({ error: "Failed to import data" });
    }
  });

  // --- Bookings ---
  app.get("/api/booking/bookings", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { status, fromDate, toDate, staffId, departmentId, page, pageSize, search, sortBy, sortDir } = req.query;
      
      // Handle special "outdated_confirmed" filter at storage level
      const isOutdatedFilter = status === 'outdated_confirmed';

      // Sort whitelist with graceful fallback to defaults
      const SORTABLE_BY = ['slotDate', 'customerName', 'status', 'createdAt', 'updatedAt'] as const;
      const rawSortBy = typeof sortBy === 'string' ? sortBy : '';
      const rawSortDir = typeof sortDir === 'string' ? sortDir : '';
      const normalizedSortBy = (SORTABLE_BY as readonly string[]).includes(rawSortBy) ? rawSortBy : 'slotDate';
      const normalizedSortDir = rawSortDir === 'asc' ? 'asc' : 'desc';

      const result = await storage.getBookingsForUser(effectiveUserId, {
        status: isOutdatedFilter ? undefined : status as string,
        fromDate: fromDate as string,
        toDate: toDate as string,
        staffId: staffId ? parseInt(staffId as string) : undefined,
        departmentId: departmentId ? parseInt(departmentId as string) : undefined,
        page: page ? parseInt(page as string) : 1,
        pageSize: pageSize ? parseInt(pageSize as string) : 20,
        search: search as string,
        outdatedConfirmed: isOutdatedFilter,
        sortBy: normalizedSortBy,
        sortDir: normalizedSortDir,
      });
      
      // Batch-fetch custom field definitions + values (one query each)
      const customFields = await storage.getBookingCustomFieldsForUser(effectiveUserId);
      const bookingIds = result.bookings.map((b) => b.id);
      const fieldValues = await storage.getBookingCustomFieldValuesForBookings(bookingIds);

      // Group values by booking id
      const valuesByBooking = new Map<number, Array<{ fieldId: number; value: string }>>();
      for (const v of fieldValues) {
        const list = valuesByBooking.get(v.bookingId) || [];
        list.push({ fieldId: v.fieldId, value: v.value });
        valuesByBooking.set(v.bookingId, list);
      }

      // Enrich bookings with department/staff names + custom field values
      const enrichedBookings = await Promise.all(
        result.bookings.map(async (booking) => {
          const [department, staff] = await Promise.all([
            booking.departmentId ? storage.getBookingDepartment(booking.departmentId) : null,
            booking.staffId ? storage.getBookingStaff(booking.staffId) : null,
          ]);
          return {
            ...booking,
            departmentName: department?.name || null,
            staffName: staff?.name || null,
            customFieldValues: valuesByBooking.get(booking.id) || [],
          };
        })
      );

      const customFieldsForClient = customFields.map((f) => ({
        id: f.id,
        name: f.name,
        fieldType: f.fieldType,
        isRequired: f.isRequired,
        displayOrder: f.displayOrder,
        options: f.options,
        calcOperation: f.calcOperation,
        calcFieldAId: f.calcFieldAId,
        calcFieldBId: f.calcFieldBId,
        calcFormula: f.calcFormula,
      }));

      res.json({ bookings: enrichedBookings, customFields: customFieldsForClient, total: result.total });
    } catch (error: any) {
      console.error("Get bookings error:", error);
      res.status(500).json({ error: "Failed to fetch bookings" });
    }
  });

  app.get("/api/booking/bookings/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const bookingId = parseInt(req.params.id);
      if (!Number.isInteger(bookingId)) {
        return res.status(400).json({ error: "Invalid booking id" });
      }
      const booking = await storage.getBooking(bookingId);
      if (!booking || booking.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Booking not found" });
      }
      const [department, staff, customFieldValues] = await Promise.all([
        booking.departmentId ? storage.getBookingDepartment(booking.departmentId) : null,
        booking.staffId ? storage.getBookingStaff(booking.staffId) : null,
        storage.getBookingCustomFieldValues(booking.id),
      ]);
      res.json({
        ...booking,
        departmentName: department?.name || null,
        staffName: staff?.name || null,
        customFieldValues: customFieldValues.map((v) => ({ fieldId: v.fieldId, value: v.value })),
      });
    } catch (error: any) {
      console.error("Get booking error:", error);
      res.status(500).json({ error: "Failed to fetch booking" });
    }
  });

  app.post("/api/booking/bookings", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { departmentId, staffId, slotDate, startTime, endTime, customerPhone, customerName, nodeId, bookingLabel, metadata } = req.body;

      if (!departmentId || !staffId || !slotDate || !startTime || !endTime || !customerPhone) {
        return res.status(400).json({ error: "Missing required fields" });
      }

      // Check slot availability
      const availability = await storage.checkSlotAvailability(staffId, slotDate, startTime, endTime);
      if (!availability.available) {
        return res.status(409).json({ 
          error: "Slot not available", 
          existingCount: availability.existingCount,
          capacity: availability.capacity 
        });
      }

      const booking = await storage.createBooking({
        userId: effectiveUserId,
        departmentId,
        staffId,
        slotDate,
        startTime,
        endTime,
        customerPhone,
        customerName: customerName || null,
        nodeId: nodeId || null,
        bookingLabel: bookingLabel || null,
        metadata: metadata || null,
        status: "confirmed",
      });
      res.json(booking);
    } catch (error: any) {
      console.error("Create booking error:", error);
      res.status(500).json({ error: "Failed to create booking" });
    }
  });

  // Manual booking (business owner creates a booking directly, bypassing the chatbot).
  // Tenant-scoped, overlap-based availability, stores user-defined custom field values.
  app.post("/api/booking/bookings/manual", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { departmentId, staffId, slotDate, startTime, endTime, customerName, customerPhone, bookingLabel, customFieldValues, endDate, endDayStartTime, endDayEndTime } = req.body;

      // Basic required fields
      if (!departmentId || !staffId || !slotDate || !startTime || !endTime || !customerPhone) {
        return res.status(400).json({ error: "Missing required fields" });
      }
      const deptId = Number(departmentId);
      const staffIdNum = Number(staffId);
      if (!Number.isInteger(deptId) || !Number.isInteger(staffIdNum)) {
        return res.status(400).json({ error: "Invalid department or staff ID" });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(slotDate)) {
        return res.status(400).json({ error: "slotDate must be YYYY-MM-DD" });
      }
      if (!/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(endTime)) {
        return res.status(400).json({ error: "startTime and endTime must be HH:MM" });
      }
      if (startTime >= endTime) {
        return res.status(400).json({ error: "startTime must be before endTime" });
      }

      // Multi-day range validation: endDate is optional; NULL/equal-to-slotDate = single-day.
      let normalizedEndDate: string | null = null;
      if (endDate !== undefined && endDate !== null && endDate !== "") {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
          return res.status(400).json({ error: "endDate must be YYYY-MM-DD" });
        }
        if (endDate < slotDate) {
          return res.status(400).json({ error: "endDate must be on or after slotDate" });
        }
        const spanDays = Math.round(
          (new Date(endDate + "T00:00:00Z").getTime() - new Date(slotDate + "T00:00:00Z").getTime()) / 86400000
        );
        if (spanDays > 31) {
          return res.status(400).json({ error: "Booking cannot span more than 31 days" });
        }
        normalizedEndDate = endDate === slotDate ? null : endDate;
      }

      // End-day window validation: optional; both-or-neither, HH:MM, ordered,
      // only valid for a multi-day booking, and collapsed to NULL when equal to
      // the main window.
      let normalizedEndDayStartTime: string | null = null;
      let normalizedEndDayEndTime: string | null = null;
      const hasEndDayStart = endDayStartTime !== undefined && endDayStartTime !== null && endDayStartTime !== "";
      const hasEndDayEnd = endDayEndTime !== undefined && endDayEndTime !== null && endDayEndTime !== "";
      if (hasEndDayStart !== hasEndDayEnd) {
        return res.status(400).json({ error: "endDayStartTime and endDayEndTime must be set together" });
      }
      if (hasEndDayStart) {
        if (!/^\d{2}:\d{2}$/.test(endDayStartTime) || !/^\d{2}:\d{2}$/.test(endDayEndTime)) {
          return res.status(400).json({ error: "endDayStartTime and endDayEndTime must be HH:MM" });
        }
        if (endDayEndTime <= endDayStartTime) {
          return res.status(400).json({ error: "endDayEndTime must be after endDayStartTime" });
        }
        if (normalizedEndDate === null) {
          return res.status(400).json({ error: "end-day times require an end date" });
        }
        const sameAsMain = endDayStartTime === startTime && endDayEndTime === endTime;
        normalizedEndDayStartTime = sameAsMain ? null : endDayStartTime;
        normalizedEndDayEndTime = sameAsMain ? null : endDayEndTime;
      }

      // Ownership checks (Phase 2A pattern)
      const dept = await storage.getBookingDepartment(deptId);
      if (!dept || dept.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Service not found" });
      }
      const staff = await storage.getBookingStaff(staffIdNum);
      if (!staff || staff.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Provider not found" });
      }
      if (staff.departmentId !== deptId) {
        return res.status(400).json({ error: "Provider does not belong to the selected service" });
      }

      // Slot-window containment: each day's window must fit inside one active
      // slot window on EVERY day in the range (strict per-day containment; the
      // last day may use its own window).
      const staffSlots = await storage.getBookingStaffSlots(staff.id);
      const proposedWindow: OccupiedWindowSource = {
        slotDate,
        endDate: normalizedEndDate,
        startTime,
        endTime,
        endDayStartTime: normalizedEndDayStartTime,
        endDayEndTime: normalizedEndDayEndTime,
      };
      for (const d of eachDateInRange(slotDate, normalizedEndDate ?? slotDate)) {
        const [ws, we] = occupiedWindowForDate(proposedWindow, d);
        const dayOfWeek = dayOfWeekFromDate(d);
        const daySlots = staffSlots.filter((s) => s.dayOfWeek === dayOfWeek && s.isActive);
        if (daySlots.length === 0 || !daySlots.some((s) => s.startTime <= ws && s.endTime >= we)) {
          return res.status(400).json({ error: `Booking time is outside staff availability on ${formatWeekdayDate(d)}` });
        }
      }

      // Fetch the user's active custom field definitions for validation + enrichment
      const fieldDefs = await storage.getBookingCustomFieldsForUser(effectiveUserId);
      const fieldById = new Map<number, schema.BookingCustomField>();
      for (const f of fieldDefs) fieldById.set(f.id, f);

      // Normalize submitted values
      const submittedEntries: { fieldId: number; raw: string }[] = [];
      if (customFieldValues && typeof customFieldValues === "object") {
        for (const [key, value] of Object.entries(customFieldValues as Record<string, unknown>)) {
          const id = Number(key);
          if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid custom field ID" });
          submittedEntries.push({ fieldId: id, raw: String(value ?? "") });
        }
      }

      // Reject unknown/cross-tenant/soft-deleted and calculation fields
      for (const entry of submittedEntries) {
        const field = fieldById.get(entry.fieldId);
        if (!field) return res.status(404).json({ error: "Referenced field not found" });
        if (field.fieldType === "calculation") {
          return res.status(400).json({ error: "Calculation fields are computed, not submitted" });
        }
      }

      // Validate values + required, collecting validated values
      const validatedValues: { fieldId: number; value: string }[] = [];
      for (const field of fieldDefs) {
        if (field.fieldType === "calculation") continue;
        const entry = submittedEntries.find((e) => e.fieldId === field.id);
        const value = entry ? entry.raw.trim() : "";

        if (field.isRequired && value.length === 0) {
          return res.status(400).json({ error: `Field "${field.name}" is required` });
        }
        if (value.length === 0) continue;

        if (field.fieldType === "number" && !Number.isFinite(Number(value))) {
          return res.status(400).json({ error: `Field "${field.name}" must be a number` });
        }
        if (field.fieldType === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
          return res.status(400).json({ error: `Field "${field.name}" must be a date (YYYY-MM-DD)` });
        }
        if (field.fieldType === "boolean" && value !== "true" && value !== "false") {
          return res.status(400).json({ error: `Field "${field.name}" must be true or false` });
        }
        if (field.fieldType === "select" && (!field.options || !field.options.includes(value))) {
          return res.status(400).json({ error: `Field "${field.name}" has an invalid option` });
        }
        validatedValues.push({ fieldId: field.id, value });
      }

      // Pre-check availability (fast path) across the full range
      const overlap = await storage.checkBookingOverlap(staff.id, slotDate, startTime, endTime, effectiveUserId, undefined, normalizedEndDate ?? undefined, normalizedEndDayStartTime ?? undefined, normalizedEndDayEndTime ?? undefined);
      if (!overlap.available) {
        return res.status(409).json({ error: "Slot not available" });
      }

      // Atomic insert (advisory lock + re-check + insert booking + values)
      let result;
      try {
        result = await storage.createManualBookingWithValues(
          {
            userId: effectiveUserId,
            departmentId: deptId,
            staffId: staff.id,
            slotDate,
            endDate: normalizedEndDate,
            startTime,
            endTime,
            endDayStartTime: normalizedEndDayStartTime,
            endDayEndTime: normalizedEndDayEndTime,
            customerPhone,
            customerName: customerName || null,
            bookingLabel: bookingLabel || null,
            status: "confirmed",
          },
          validatedValues
        );
      } catch (err) {
        if (err instanceof BookingSlotUnavailableError) {
          return res.status(409).json({ error: "Slot not available" });
        }
        throw err;
      }

      // Enrich values with field name + type
      const enrichedValues = result.values.map((v) => {
        const field = fieldById.get(v.fieldId);
        return {
          fieldId: v.fieldId,
          fieldName: field?.name ?? "",
          fieldType: field?.fieldType ?? "",
          value: v.value,
        };
      });

      res.status(201).json({ booking: result.booking, customFieldValues: enrichedValues });
    } catch (error: any) {
      console.error("Manual booking error:", error);
      res.status(500).json({ error: "Failed to create booking" });
    }
  });

  app.put("/api/booking/bookings/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const bookingId = parseInt(req.params.id);
      if (isNaN(bookingId)) return res.status(400).json({ error: "Invalid ID" });

      const booking = await storage.getBooking(bookingId);
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (booking.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      const {
        id: _id,
        userId: _userId,
        customFieldValues,
        sendNotification,
        ...rest
      } = req.body;

      // Whitelist accepted booking fields
      const updateData: Partial<schema.Booking> = {};
      if (rest.customerName !== undefined) updateData.customerName = rest.customerName || null;
      if (rest.customerPhone !== undefined) updateData.customerPhone = rest.customerPhone;
      if (rest.bookingLabel !== undefined) updateData.bookingLabel = rest.bookingLabel || null;
      if (rest.customField1Value !== undefined) updateData.customField1Value = rest.customField1Value || null;
      if (rest.customField2Value !== undefined) updateData.customField2Value = rest.customField2Value || null;
      if (rest.departmentId !== undefined) updateData.departmentId = rest.departmentId;
      if (rest.staffId !== undefined) updateData.staffId = rest.staffId;
      if (rest.slotDate !== undefined) updateData.slotDate = rest.slotDate;
      // Only accept endDate as part of an appointment change; otherwise leave the stored
      // value untouched (prevents a customer-only edit from accidentally collapsing a range).
      if (rest.endDate !== undefined && (
        rest.slotDate !== undefined ||
        rest.startTime !== undefined ||
        rest.endTime !== undefined ||
        rest.staffId !== undefined ||
        rest.departmentId !== undefined
      )) {
        updateData.endDate = rest.endDate;
      }
      // Only accept end-day times as part of an appointment change (same guard).
      if ((rest.endDayStartTime !== undefined || rest.endDayEndTime !== undefined) && (
        rest.slotDate !== undefined ||
        rest.startTime !== undefined ||
        rest.endTime !== undefined ||
        rest.endDate !== undefined ||
        rest.staffId !== undefined ||
        rest.departmentId !== undefined
      )) {
        if (rest.endDayStartTime !== undefined) updateData.endDayStartTime = rest.endDayStartTime;
        if (rest.endDayEndTime !== undefined) updateData.endDayEndTime = rest.endDayEndTime;
      }
      if (rest.startTime !== undefined) updateData.startTime = rest.startTime;
      if (rest.endTime !== undefined) updateData.endTime = rest.endTime;
      if (rest.status !== undefined) updateData.status = rest.status;

      // Determine whether the appointment changed (drives availability + notification)
      const appointmentChanged =
        updateData.departmentId !== undefined ||
        updateData.staffId !== undefined ||
        updateData.slotDate !== undefined ||
        updateData.endDate !== undefined ||
        updateData.startTime !== undefined ||
        updateData.endTime !== undefined ||
        updateData.endDayStartTime !== undefined ||
        updateData.endDayEndTime !== undefined;

      const newStaffId = updateData.staffId ?? booking.staffId;
      const newSlotDate = updateData.slotDate ?? booking.slotDate;
      const newStartTime = updateData.startTime ?? booking.startTime;
      const newEndTime = updateData.endTime ?? booking.endTime;

      // Validate + normalize the multi-day range (only when the appointment's
      // date/time changed; otherwise preserve the stored value untouched).
      if (appointmentChanged) {
        const rawEndDate = updateData.endDate !== undefined ? updateData.endDate : booking.endDate;
        if (rawEndDate !== undefined && rawEndDate !== null && rawEndDate !== "") {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(rawEndDate)) {
            return res.status(400).json({ error: "endDate must be YYYY-MM-DD" });
          }
          if (rawEndDate < newSlotDate) {
            return res.status(400).json({ error: "endDate must be on or after slotDate" });
          }
          const spanDays = Math.round(
            (new Date(rawEndDate + "T00:00:00Z").getTime() - new Date(newSlotDate + "T00:00:00Z").getTime()) / 86400000
          );
          if (spanDays > 31) {
            return res.status(400).json({ error: "Booking cannot span more than 31 days" });
          }
          updateData.endDate = rawEndDate === newSlotDate ? null : rawEndDate;
        } else {
          updateData.endDate = null;
        }

        const effectiveEndDate = updateData.endDate !== undefined ? updateData.endDate : (booking.endDate ?? null);

        // End-day window validation + normalization. Single-day result always
        // clears end-day times; multi-day validates both-or-neither / HH:MM /
        // ordering and collapses an identical window to NULL.
        if (effectiveEndDate === null) {
          const explicitStart = updateData.endDayStartTime != null && updateData.endDayStartTime !== "";
          const explicitEnd = updateData.endDayEndTime != null && updateData.endDayEndTime !== "";
          if (explicitStart || explicitEnd) {
            return res.status(400).json({ error: "end-day times require an end date" });
          }
          updateData.endDayStartTime = null;
          updateData.endDayEndTime = null;
        } else {
          const rawStart = updateData.endDayStartTime !== undefined ? updateData.endDayStartTime : booking.endDayStartTime;
          const rawEnd = updateData.endDayEndTime !== undefined ? updateData.endDayEndTime : booking.endDayEndTime;
          const hasStart = rawStart != null && rawStart !== "";
          const hasEnd = rawEnd != null && rawEnd !== "";
          if (hasStart !== hasEnd) {
            return res.status(400).json({ error: "endDayStartTime and endDayEndTime must be set together" });
          }
          if (hasStart && hasEnd) {
            if (!/^\d{2}:\d{2}$/.test(rawStart) || !/^\d{2}:\d{2}$/.test(rawEnd)) {
              return res.status(400).json({ error: "endDayStartTime and endDayEndTime must be HH:MM" });
            }
            if (rawEnd <= rawStart) {
              return res.status(400).json({ error: "endDayEndTime must be after endDayStartTime" });
            }
            const sameAsMain = rawStart === newStartTime && rawEnd === newEndTime;
            updateData.endDayStartTime = sameAsMain ? null : rawStart;
            updateData.endDayEndTime = sameAsMain ? null : rawEnd;
          } else {
            updateData.endDayStartTime = null;
            updateData.endDayEndTime = null;
          }
        }
      }
      const newEndDate = updateData.endDate !== undefined ? updateData.endDate : (booking.endDate ?? null);
      const newEndDayStartTime = updateData.endDayStartTime !== undefined ? updateData.endDayStartTime : (booking.endDayStartTime ?? null);
      const newEndDayEndTime = updateData.endDayEndTime !== undefined ? updateData.endDayEndTime : (booking.endDayEndTime ?? null);

      // Per-day slot-window containment when the appointment date/time changed
      if (appointmentChanged) {
        const staffSlots = await storage.getBookingStaffSlots(newStaffId);
        const proposedWindow: OccupiedWindowSource = {
          slotDate: newSlotDate,
          endDate: newEndDate,
          startTime: newStartTime,
          endTime: newEndTime,
          endDayStartTime: newEndDayStartTime,
          endDayEndTime: newEndDayEndTime,
        };
        for (const d of eachDateInRange(newSlotDate, newEndDate ?? newSlotDate)) {
          const [ws, we] = occupiedWindowForDate(proposedWindow, d);
          const dayOfWeek = dayOfWeekFromDate(d);
          const daySlots = staffSlots.filter((s) => s.dayOfWeek === dayOfWeek && s.isActive);
          if (daySlots.length === 0 || !daySlots.some((s) => s.startTime <= ws && s.endTime >= we)) {
            return res.status(400).json({ error: `Booking time is outside staff availability on ${formatWeekdayDate(d)}` });
          }
        }

        // Availability check across the range (exclude this booking)
        const overlap = await storage.checkBookingOverlap(newStaffId, newSlotDate, newStartTime, newEndTime, effectiveUserId, bookingId, newEndDate ?? undefined, newEndDayStartTime ?? undefined, newEndDayEndTime ?? undefined);
        if (!overlap.available) {
          return res.status(409).json({ error: "Slot not available" });
        }
      }

      // Update the booking row
      const updated = await storage.updateBooking(bookingId, updateData);

      // Upsert custom field values (replace-all strategy)
      if (customFieldValues !== undefined && typeof customFieldValues === "object") {
        const fieldDefs = await storage.getBookingCustomFieldsForUser(effectiveUserId);
        const fieldById = new Map(fieldDefs.map((f) => [f.id, f]));
        const values: { fieldId: number; value: string }[] = [];
        for (const [key, raw] of Object.entries(customFieldValues as Record<string, unknown>)) {
          const fieldId = Number(key);
          if (!Number.isInteger(fieldId)) return res.status(400).json({ error: "Invalid custom field ID" });
          const field = fieldById.get(fieldId);
          if (!field) return res.status(404).json({ error: "Referenced field not found" });
          if (field.fieldType === "calculation") continue; // computed, not stored
          const value = String(raw ?? "").trim();
          if (value === "") continue; // omitted -> removed on replace
          if (field.fieldType === "number" && !Number.isFinite(Number(value))) {
            return res.status(400).json({ error: `Field "${field.name}" must be a number` });
          }
          if (field.fieldType === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
            return res.status(400).json({ error: `Field "${field.name}" must be a date (YYYY-MM-DD)` });
          }
          if (field.fieldType === "boolean" && value !== "true" && value !== "false") {
            return res.status(400).json({ error: `Field "${field.name}" must be true or false` });
          }
          if (field.fieldType === "select" && (!field.options || !field.options.includes(value))) {
            return res.status(400).json({ error: `Field "${field.name}" has an invalid option` });
          }
          values.push({ fieldId, value });
        }
        await storage.setBookingCustomFieldValues(bookingId, values);
      }

      // Send reschedule notification when the appointment changed
      if (appointmentChanged && sendNotification) {
        try {
          const channels = await storage.getChannelsForUser(effectiveUserId);
          const activeChannel = channels.find((ch: any) => ch.status === "ACTIVE" && ch.authStatus === "AUTHORIZED");
          if (activeChannel && (activeChannel.whapiChannelToken || activeChannel.waiaConnectionId)) {
            const staff = await storage.getBookingStaff(newStaffId);
            const dept = await storage.getBookingDepartment(updateData.departmentId ?? booking.departmentId);
            const userSettings = await storage.getUserBookingSettings(effectiveUserId);
            let message = userSettings?.rescheduleMessage || `Your booking has been rescheduled.\n\nOld: {{oldDate}} at {{oldTime}}\nNew: {{date}} at {{time}}\nDepartment: {{department}}\nStaff: {{staff}}\n\nWe look forward to seeing you!`;
            message = renderBookingTemplate(message, {
              customerName: booking.customerName,
              date: newSlotDate,
              time: newStartTime,
              dateRange: formatBookingDateRange(newSlotDate, newEndDate),
              endDate: newEndDate ?? newSlotDate,
              endTime: newEndTime,
              department: dept?.name,
              staff: staff?.name,
              oldDate: booking.slotDate,
              oldTime: booking.startTime,
            });
            await messaging.sendMessage(activeChannel, booking.customerPhone, {
              kind: "text",
              body: message,
            });
          }
        } catch (notifyErr) {
          console.error("Failed to send reschedule notification:", notifyErr);
        }
      }

      res.json(updated);
    } catch (error: any) {
      console.error("Update booking error:", error);
      res.status(500).json({ error: "Failed to update booking" });
    }
  });

  // Confirm booking with optional notification
  app.post("/api/booking/bookings/:id/confirm", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const bookingId = parseInt(req.params.id);
      if (isNaN(bookingId)) return res.status(400).json({ error: "Invalid ID" });

      const booking = await storage.getBooking(bookingId);
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (booking.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      // Update status to confirmed
      const updated = await storage.updateBooking(bookingId, { status: 'confirmed' });

      // Send notification if requested
      const { sendNotification } = req.body;
      if (sendNotification) {
        try {
          const channels = await storage.getChannelsForUser(effectiveUserId);
          const activeChannel = channels.find((ch: any) => ch.status === "ACTIVE" && ch.authStatus === "AUTHORIZED");
          
          if (activeChannel && (activeChannel.whapiChannelToken || activeChannel.waiaConnectionId)) {
            const staff = await storage.getBookingStaff(booking.staffId);
            const dept = await storage.getBookingDepartment(booking.departmentId);
            
            // Get customizable message from per-user settings or use default
            const userSettings = await storage.getUserBookingSettings(effectiveUserId);
            let message = userSettings?.confirmMessage || `Your booking has been confirmed!\n\nDate: {{date}}\nTime: {{time}}\nDepartment: {{department}}\nStaff: {{staff}}\n\nWe look forward to seeing you!`;
            
            // Replace template variables
            message = renderBookingTemplate(message, {
              customerName: booking.customerName,
              date: booking.slotDate,
              time: booking.startTime,
              dateRange: formatBookingDateRange(booking.slotDate, booking.endDate),
              endDate: booking.endDate ?? booking.slotDate,
              endTime: booking.endTime,
              department: dept?.name,
              staff: staff?.name,
            });
            
            await messaging.sendMessage(activeChannel, booking.customerPhone, {
              kind: "text",
              body: message,
            });
          }
        } catch (notifyErr) {
          console.error("Failed to send confirmation notification:", notifyErr);
        }
      }

      res.json(updated);
    } catch (error: any) {
      console.error("Confirm booking error:", error);
      res.status(500).json({ error: "Failed to confirm booking" });
    }
  });

  // Cancel booking with optional notification
  app.post("/api/booking/bookings/:id/cancel", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const bookingId = parseInt(req.params.id);
      if (isNaN(bookingId)) return res.status(400).json({ error: "Invalid ID" });

      const booking = await storage.getBooking(bookingId);
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (booking.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      // Update status to cancelled
      const updated = await storage.updateBooking(bookingId, { status: 'cancelled' });

      // Send notification if requested
      const { sendNotification } = req.body;
      if (sendNotification) {
        try {
          const channels = await storage.getChannelsForUser(effectiveUserId);
          const activeChannel = channels.find((ch: any) => ch.status === "ACTIVE" && ch.authStatus === "AUTHORIZED");
          
          if (activeChannel && (activeChannel.whapiChannelToken || activeChannel.waiaConnectionId)) {
            const staff = await storage.getBookingStaff(booking.staffId);
            const dept = await storage.getBookingDepartment(booking.departmentId);
            
            // Get customizable message from per-user settings or use default
            const userSettings = await storage.getUserBookingSettings(effectiveUserId);
            let message = userSettings?.cancelMessage || `Your booking has been cancelled.\n\nDate: {{date}}\nTime: {{time}}\nDepartment: {{department}}\n\nIf you have questions, please contact us.`;
            
            // Replace template variables
            message = renderBookingTemplate(message, {
              customerName: booking.customerName,
              date: booking.slotDate,
              time: booking.startTime,
              dateRange: formatBookingDateRange(booking.slotDate, booking.endDate),
              endDate: booking.endDate ?? booking.slotDate,
              endTime: booking.endTime,
              department: dept?.name,
              staff: staff?.name,
            });
            
            await messaging.sendMessage(activeChannel, booking.customerPhone, {
              kind: "text",
              body: message,
            });
          }
        } catch (notifyErr) {
          console.error("Failed to send cancellation notification:", notifyErr);
        }
      }

      res.json(updated);
    } catch (error: any) {
      console.error("Cancel booking error:", error);
      res.status(500).json({ error: "Failed to cancel booking" });
    }
  });

  // Get user's booking notification settings
  app.get("/api/booking/notification-settings", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const settings = await storage.getUserBookingSettings(effectiveUserId);
      
      res.json({
        confirmMessage: settings?.confirmMessage || null,
        rescheduleMessage: settings?.rescheduleMessage || null,
        cancelMessage: settings?.cancelMessage || null,
        customDayNames: settings?.customDayNames || null,
      });
    } catch (error: any) {
      console.error("Get booking notification settings error:", error);
      res.status(500).json({ error: "Failed to get settings" });
    }
  });

  // Update user's booking notification settings
  app.put("/api/booking/notification-settings", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { confirmMessage, rescheduleMessage, cancelMessage, customDayNames } = req.body;
      
      // Validate customDayNames if provided - must be array of exactly 7 strings
      let validatedDayNames: string[] | null = null;
      if (customDayNames && Array.isArray(customDayNames) && customDayNames.length === 7) {
        validatedDayNames = customDayNames.map((name: any) => String(name || ''));
      }
      
      const updated = await storage.updateUserBookingSettings(effectiveUserId, {
        confirmMessage: confirmMessage || null,
        rescheduleMessage: rescheduleMessage || null,
        cancelMessage: cancelMessage || null,
        customDayNames: validatedDayNames,
      });

      res.json({
        success: true,
        confirmMessage: updated.confirmMessage,
        rescheduleMessage: updated.rescheduleMessage,
        cancelMessage: updated.cancelMessage,
        customDayNames: updated.customDayNames,
      });
    } catch (error: any) {
      console.error("Update booking notification settings error:", error);
      res.status(500).json({ error: "Failed to update settings" });
    }
  });

  // Reschedule booking with optional notification
  app.post("/api/booking/bookings/:id/reschedule", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const bookingId = parseInt(req.params.id);
      if (isNaN(bookingId)) return res.status(400).json({ error: "Invalid ID" });

      const booking = await storage.getBooking(bookingId);
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (booking.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      const { newDate, newStartTime, newEndTime, newStaffId, newDepartmentId, sendNotification } = req.body;
      
      if (!newDate || !newStartTime || !newEndTime) {
        return res.status(400).json({ error: "New date and time are required" });
      }

      // Check if new slot is available
      const staffIdToUse = newStaffId || booking.staffId;
      const departmentIdToUse = newDepartmentId || booking.departmentId;
      const isAvailable = await storage.checkSlotAvailability(staffIdToUse, newDate, newStartTime, newEndTime);
      
      if (!isAvailable.available) {
        return res.status(400).json({ error: "The selected time slot is not available" });
      }

      // Store old booking info for notification
      const oldDate = booking.slotDate;
      const oldTime = booking.startTime;

      // Update booking with new date/time (and department if changed)
      const updated = await storage.updateBooking(bookingId, {
        slotDate: newDate,
        startTime: newStartTime,
        endTime: newEndTime,
        staffId: staffIdToUse,
        departmentId: departmentIdToUse,
      });

      // Send notification if requested
      if (sendNotification) {
        try {
          const channels = await storage.getChannelsForUser(effectiveUserId);
          const activeChannel = channels.find((ch: any) => ch.status === "ACTIVE" && ch.authStatus === "AUTHORIZED");
          
          if (activeChannel && (activeChannel.whapiChannelToken || activeChannel.waiaConnectionId)) {
            const staff = await storage.getBookingStaff(staffIdToUse);
            const dept = await storage.getBookingDepartment(departmentIdToUse);
            
            // Get customizable message from per-user settings or use default
            const userSettings = await storage.getUserBookingSettings(effectiveUserId);
            let message = userSettings?.rescheduleMessage || `Your booking has been rescheduled.\n\nOld: {{oldDate}} at {{oldTime}}\nNew: {{date}} at {{time}}\nDepartment: {{department}}\nStaff: {{staff}}\n\nWe look forward to seeing you!`;
            
            // Replace template variables
            message = renderBookingTemplate(message, {
              customerName: booking.customerName,
              date: newDate,
              time: newStartTime,
              dateRange: formatBookingDateRange(newDate),
              endDate: newDate,
              endTime: newEndTime,
              department: dept?.name,
              staff: staff?.name,
              oldDate,
              oldTime,
            });
            
            await messaging.sendMessage(activeChannel, booking.customerPhone, {
              kind: "text",
              body: message,
            });
          }
        } catch (notifyErr) {
          console.error("Failed to send reschedule notification:", notifyErr);
        }
      }

      res.json(updated);
    } catch (error: any) {
      console.error("Reschedule booking error:", error);
      res.status(500).json({ error: "Failed to reschedule booking" });
    }
  });

  // Get available slots for a staff member on a specific date (for reschedule UI)
  app.get("/api/booking/staff/:staffId/available-slots", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const staffId = parseInt(req.params.staffId);
      const { date, excludeBookingId } = req.query;
      
      if (isNaN(staffId) || !date) {
        return res.status(400).json({ error: "Staff ID and date are required" });
      }

      const effectiveUserId = getEffectiveUserId(req);
      const staff = await storage.getBookingStaff(staffId);
      
      if (!staff) {
        return res.status(404).json({ error: "Provider not found" });
      }

      // Verify ownership - staff must belong to the requesting user (or admin)
      if (staff.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized to view this staff's slots" });
      }

      const dateStr = date as string;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        return res.status(400).json({ error: "date must be YYYY-MM-DD" });
      }

      // Window-based availability (mirrors the calendar): subtract confirmed/completed
      // bookings from the staff's weekly slot windows for the requested date.
      // slotDuration and capacity are informational, not a segmentation grid.
      const slots = await storage.getBookingStaffSlotsForUser(effectiveUserId, { staffId });
      const bookings = await storage.getBookingsForCalendar(effectiveUserId, {
        from: dateStr,
        to: dateStr,
        staffId,
      });
      const windows = computeAvailableSlots(
        slots,
        bookings,
        dateStr,
        dateStr,
        excludeBookingId !== undefined ? parseInt(excludeBookingId as string) : undefined,
      );

      res.json(windows.map((w) => ({ startTime: w.startTime, endTime: w.endTime })));
    } catch (error: any) {
      console.error("Get available slots error:", error);
      res.status(500).json({ error: "Failed to get available slots" });
    }
  });

  // Bulk delete bookings (must be before :id route to avoid matching "bulk" as an id)
  app.delete("/api/booking/bookings/bulk", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { ids } = req.body;
      if (!ids || !Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ error: "No booking IDs provided" });
      }

      const effectiveUserId = getEffectiveUserId(req);
      let deletedCount = 0;

      for (const id of ids) {
        const booking = await storage.getBooking(id);
        if (booking && (booking.userId === effectiveUserId || req.user?.role === "admin")) {
          await storage.deleteBooking(id);
          deletedCount++;
        }
      }

      res.json({ success: true, deleted: deletedCount });
    } catch (error: any) {
      console.error("Bulk delete bookings error:", error);
      res.status(500).json({ error: "Failed to delete bookings" });
    }
  });

  // Bulk change status for selected bookings
  app.patch("/api/booking/bookings/bulk-status", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { ids, status } = req.body;
      if (!ids || !Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ error: "No booking IDs provided" });
      }
      const validStatuses = ['pending', 'confirmed', 'cancelled', 'completed', 'no_show'];
      if (!status || !validStatuses.includes(status)) {
        return res.status(400).json({ error: "Invalid status. Must be one of: " + validStatuses.join(', ') });
      }

      const effectiveUserId = getEffectiveUserId(req);
      const updatedCount = await storage.bulkUpdateBookingStatus(effectiveUserId, ids, status);
      res.json({ success: true, updated: updatedCount });
    } catch (error: any) {
      console.error("Bulk status change error:", error);
      res.status(500).json({ error: "Failed to update booking statuses" });
    }
  });

  // Bulk complete outdated bookings (confirmed bookings with past dates)
  app.post("/api/booking/bookings/complete-outdated", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const updatedCount = await storage.bulkCompleteOutdatedBookings(effectiveUserId);
      res.json({ success: true, updated: updatedCount });
    } catch (error: any) {
      console.error("Bulk complete outdated bookings error:", error);
      res.status(500).json({ error: "Failed to complete outdated bookings" });
    }
  });

  // Get count of outdated confirmed bookings
  app.get("/api/booking/bookings/outdated-count", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const count = await storage.countOutdatedConfirmedBookings(effectiveUserId);
      res.json({ count });
    } catch (error: any) {
      console.error("Get outdated count error:", error);
      res.status(500).json({ error: "Failed to get outdated count" });
    }
  });

  app.delete("/api/booking/bookings/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const bookingId = parseInt(req.params.id);
      if (isNaN(bookingId)) return res.status(400).json({ error: "Invalid ID" });

      const booking = await storage.getBooking(bookingId);
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (booking.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      await storage.deleteBooking(bookingId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete booking error:", error);
      res.status(500).json({ error: "Failed to delete booking" });
    }
  });

  // Check slot availability (for UI preview)
  app.get("/api/booking/availability", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { staffId, slotDate, startTime, endTime } = req.query;

      if (!staffId || !slotDate || !startTime) {
        return res.status(400).json({ error: "Missing required parameters" });
      }

      const effectiveUserId = getEffectiveUserId(req);
      const staff = await storage.getBookingStaff(parseInt(staffId as string));
      if (!staff || staff.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Provider not found" });
      }

      // endTime is optional here (legacy preview endpoint); fall back to startTime
      // (zero-width window) when the caller does not provide a duration.
      const result = await storage.checkSlotAvailability(
        staff.id,
        slotDate as string,
        startTime as string,
        (endTime as string) || (startTime as string),
        undefined,
        effectiveUserId
      );
      res.json(result);
    } catch (error: any) {
      console.error("Check availability error:", error);
      res.status(500).json({ error: "Failed to check availability" });
    }
  });

  // Get available time slots for a specific date and staff (for chatbot)
  app.get("/api/booking/available-slots", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { staffId, date } = req.query;

      if (!staffId || !date) {
        return res.status(400).json({ error: "staffId and date are required" });
      }

      const staff = await storage.getBookingStaff(parseInt(staffId as string));
      if (!staff) return res.status(404).json({ error: "Provider not found" });

      const effectiveUserId = getEffectiveUserId(req);
      if (staff.userId !== effectiveUserId && req.user?.role !== "admin") {
        return res.status(403).json({ error: "Not authorized" });
      }

      const dateStr = date as string;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        return res.status(400).json({ error: "date must be YYYY-MM-DD" });
      }

      // Window-based availability (mirrors the calendar): subtract confirmed/completed
      // bookings from the staff's weekly slot windows for the requested date.
      // slotDuration and capacity are informational, not a segmentation grid.
      const slots = await storage.getBookingStaffSlotsForUser(effectiveUserId, { staffId: staff.id });
      const bookings = await storage.getBookingsForCalendar(effectiveUserId, {
        from: dateStr,
        to: dateStr,
        staffId: staff.id,
      });
      const windows = computeAvailableSlots(slots, bookings, dateStr, dateStr);

      res.json(windows.map((w) => ({ startTime: w.startTime, endTime: w.endTime })));
    } catch (error: any) {
      console.error("Get available slots error:", error);
      res.status(500).json({ error: "Failed to get available slots" });
    }
  });

  // --- Calendar view (bookings + computed available slots) ---
  app.get("/api/booking/calendar", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { from, to, departmentId, staffId, status } = req.query;

      // Validate required params
      if (!from || !to) {
        return res.status(400).json({ error: "from and to are required (YYYY-MM-DD)" });
      }
      const fromStr = from as string;
      const toStr = to as string;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(fromStr) || !/^\d{4}-\d{2}-\d{2}$/.test(toStr)) {
        return res.status(400).json({ error: "from and to must be YYYY-MM-DD" });
      }
      if (fromStr > toStr) {
        return res.status(400).json({ error: "from must be on or before to" });
      }
      const rangeDays = Math.round(
        (new Date(toStr + "T00:00:00Z").getTime() - new Date(fromStr + "T00:00:00Z").getTime()) / 86400000
      );
      if (rangeDays > 90) {
        return res.status(400).json({ error: "Range too large (max 90 days)" });
      }
      const validStatuses = ["all", "available", "pending", "confirmed", "completed", "cancelled", "no_show"];
      if (status && !validStatuses.includes(status as string)) {
        return res.status(400).json({ error: "Invalid status. Must be one of: " + validStatuses.join(", ") });
      }

      const effectiveUserId = getEffectiveUserId(req);

      // Optional filters + ownership checks (404 on missing/cross-tenant)
      let deptId: number | undefined;
      if (departmentId !== undefined) {
        deptId = parseInt(departmentId as string);
        if (isNaN(deptId)) return res.status(400).json({ error: "Invalid departmentId" });
        const dept = await storage.getBookingDepartment(deptId);
        if (!dept || dept.userId !== effectiveUserId) {
          return res.status(404).json({ error: "Service not found" });
        }
      }
      let staffIdNum: number | undefined;
      if (staffId !== undefined) {
        staffIdNum = parseInt(staffId as string);
        if (isNaN(staffIdNum)) return res.status(400).json({ error: "Invalid staffId" });
        const staff = await storage.getBookingStaff(staffIdNum);
        if (!staff || staff.userId !== effectiveUserId) {
          return res.status(404).json({ error: "Provider not found" });
        }
      }

      // Tenant-scoped slot query (respects department/staff filters)
      const slots = await storage.getBookingStaffSlotsForUser(effectiveUserId, {
        departmentId: deptId,
        staffId: staffIdNum,
      });

      // Tenant-scoped booking query (status=available -> empty bookings)
      const statusFilter = status && status !== "all" && status !== "available" ? (status as string) : undefined;
      const bookings = status === "available"
        ? []
        : await storage.getBookingsForCalendar(effectiveUserId, {
            from: fromStr,
            to: toStr,
            departmentId: deptId,
            staffId: staffIdNum,
            status: statusFilter,
          });

      // Availability must reflect real occupancy (confirmed/completed only),
      // independent of the display status filter. Reuse `bookings` only when it
      // already equals that set (default); otherwise fetch the blocking set explicitly.
      const availabilityBookings = (!status || status === "all")
        ? bookings
        : await storage.getBookingsForCalendar(effectiveUserId, {
            from: fromStr,
            to: toStr,
            departmentId: deptId,
            staffId: staffIdNum,
          });

      // Compute available slots in memory
      const availableSlots = computeAvailableSlots(slots, availabilityBookings, fromStr, toStr);

      res.json({
        range: { from: fromStr, to: toStr },
        timezone: "Asia/Bahrain",
        today: todayInBahrain(),
        bookings,
        availableSlots,
      });
    } catch (error: any) {
      console.error("Get calendar error:", error);
      res.status(500).json({ error: "Failed to fetch calendar" });
    }
  });

  // --- Booking Custom Fields (user-defined, max 5 per tenant) ---
  app.get("/api/booking/custom-fields", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const fields = await storage.getBookingCustomFieldsForUser(effectiveUserId);
      res.json(fields);
    } catch (error: any) {
      console.error("Get custom fields error:", error);
      res.status(500).json({ error: "Failed to fetch custom fields" });
    }
  });

  app.post("/api/booking/custom-fields", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { name, fieldType, isRequired, options, defaultValue, calcOperation, calcFieldAId, calcFieldBId, calcFormula } = req.body;

      if (!name || typeof name !== "string" || name.trim().length === 0) {
        return res.status(400).json({ error: "Field name is required" });
      }
      const trimmedName = name.trim();
      if (trimmedName.length > 255) {
        return res.status(400).json({ error: "Field name must be at most 255 characters" });
      }

      const validTypes = ["text", "number", "date", "boolean", "select", "calculation"];
      const type = fieldType || "text";
      if (!validTypes.includes(type)) {
        return res.status(400).json({ error: "Invalid field type" });
      }

      // Max N active fields (default 5, admin-overridable up to 10). NOTE:
      // theoretical race condition — two simultaneous POSTs could both pass this
      // check and exceed the limit. Acceptable for now; add a transaction/lock if
      // this ever matters in practice.
      const user = await storage.getUser(effectiveUserId);
      const limit = Math.min(
        user?.customFieldsLimit ?? CUSTOM_FIELDS_DEFAULT_LIMIT,
        CUSTOM_FIELDS_MAX_LIMIT
      );
      const activeCount = await storage.countActiveBookingCustomFields(effectiveUserId);
      if (activeCount >= limit) {
        return res.status(400).json({ error: `Maximum of ${limit} custom fields reached` });
      }

      const existing = await storage.getBookingCustomFieldsForUser(effectiveUserId);
      if (existing.some((f) => f.name.toLowerCase() === trimmedName.toLowerCase())) {
        return res.status(400).json({ error: "A custom field with this name already exists" });
      }

      let validatedOptions: string[] | null = null;
      if (type === "select") {
        if (!Array.isArray(options) || options.length === 0) {
          return res.status(400).json({ error: "Select fields require at least one option" });
        }
        if (options.length > 20) {
          return res.status(400).json({ error: "Select fields support at most 20 options" });
        }
        validatedOptions = options.map((o: any) => String(o || "").trim()).filter(Boolean);
        if (validatedOptions.length === 0) {
          return res.status(400).json({ error: "Select fields require at least one option" });
        }
      }

      let calcOperationVal: "add" | "subtract" | "multiply" | "divide" | null = null;
      let calcFieldAIdVal: number | null = null;
      let calcFieldBIdVal: number | null = null;
      let calcFormulaVal: string | null = null;
      if (type === "calculation") {
        const rawFormula = calcFormula != null ? String(calcFormula).trim() : "";
        if (rawFormula) {
          // Formula mode (Phase 3G-7): parse → resolve → validate → canonicalize.
          const tenantFields = await storage.getBookingCustomFieldsForUser(effectiveUserId);
          const refs = tenantFields.map((f) => ({ id: f.id, name: f.name, fieldType: f.fieldType }));
          let canonical: string;
          try {
            canonical = compileFormula(rawFormula, refs).canonical;
          } catch (err: any) {
            return res.status(400).json({ error: err?.message || "Invalid formula", code: err?.code || "PARSE_ERROR" });
          }
          if (detectCalcCycle(tenantFields, null, canonical)) {
            return res.status(400).json({ error: "Formula creates a circular reference", code: "CIRCULAR_REF" });
          }
          calcFormulaVal = canonical;
        } else {
          const validOps = ["add", "subtract", "multiply", "divide"];
          if (!validOps.includes(calcOperation)) {
            return res.status(400).json({ error: "Calculation fields require a valid operation" });
          }
          const aId = parseInt(calcFieldAId);
          const bId = parseInt(calcFieldBId);
          if (isNaN(aId) || isNaN(bId)) {
            return res.status(400).json({ error: "Calculation fields require two referenced fields" });
          }
          if (aId === bId) {
            return res.status(400).json({ error: "Calculation fields must reference two different fields" });
          }
          const [refA, refB] = await Promise.all([
            storage.getBookingCustomField(aId),
            storage.getBookingCustomField(bId),
          ]);
          if (!refA || !refB || refA.userId !== effectiveUserId || refB.userId !== effectiveUserId) {
            return res.status(404).json({ error: "Referenced field not found" });
          }
          if (refA.fieldType !== "number" || refB.fieldType !== "number") {
            return res.status(400).json({ error: "Calculation fields can only reference number fields" });
          }
          if (!refA.isActive || !refB.isActive) {
            return res.status(400).json({ error: "Calculation fields can only reference active fields" });
          }
          calcOperationVal = calcOperation;
          calcFieldAIdVal = aId;
          calcFieldBIdVal = bId;
        }
      }

      const field = await storage.createBookingCustomField({
        userId: effectiveUserId,
        name: trimmedName,
        fieldType: type as any,
        isRequired: !!isRequired,
        displayOrder: existing.length,
        options: validatedOptions,
        defaultValue: defaultValue ? String(defaultValue) : null,
        calcOperation: calcOperationVal,
        calcFieldAId: calcFieldAIdVal,
        calcFieldBId: calcFieldBIdVal,
        calcFormula: calcFormulaVal,
      });

      res.json(field);
    } catch (error: any) {
      console.error("Create custom field error:", error);
      res.status(500).json({ error: "Failed to create custom field" });
    }
  });

  // NOTE: must be registered before PATCH /:id so "reorder" isn't captured as an id
  app.patch("/api/booking/custom-fields/reorder", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const { ids } = req.body;

      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ error: "ids array is required" });
      }

      const fields = await storage.getBookingCustomFieldsForUser(effectiveUserId);
      const fieldIdSet = new Set(fields.map((f) => f.id));
      for (const id of ids) {
        if (!fieldIdSet.has(Number(id))) {
          return res.status(404).json({ error: "One or more custom fields not found" });
        }
      }

      await storage.reorderBookingCustomFields(effectiveUserId, ids.map(Number));
      res.json({ success: true });
    } catch (error: any) {
      console.error("Reorder custom fields error:", error);
      res.status(500).json({ error: "Failed to reorder custom fields" });
    }
  });

  app.patch("/api/booking/custom-fields/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const fieldId = parseInt(req.params.id);
      if (isNaN(fieldId)) return res.status(400).json({ error: "Invalid ID" });

      const field = await storage.getBookingCustomField(fieldId);
      if (!field || field.userId !== getEffectiveUserId(req)) {
        return res.status(404).json({ error: "Custom field not found" });
      }

      const { name, fieldType, isRequired, options, defaultValue, calcOperation, calcFieldAId, calcFieldBId, calcFormula } = req.body;
      const updateData: Record<string, any> = {};

      if (name !== undefined) {
        const trimmedName = String(name).trim();
        if (trimmedName.length === 0) return res.status(400).json({ error: "Field name is required" });
        if (trimmedName.length > 255) return res.status(400).json({ error: "Field name must be at most 255 characters" });
        const existing = await storage.getBookingCustomFieldsForUser(getEffectiveUserId(req));
        if (existing.some((f) => f.id !== fieldId && f.name.toLowerCase() === trimmedName.toLowerCase())) {
          return res.status(400).json({ error: "A custom field with this name already exists" });
        }
        updateData.name = trimmedName;
      }

      if (fieldType !== undefined) {
        const validTypes = ["text", "number", "date", "boolean", "select", "calculation"];
        if (!validTypes.includes(fieldType)) return res.status(400).json({ error: "Invalid field type" });
        updateData.fieldType = fieldType;
      }

      if (isRequired !== undefined) {
        updateData.isRequired = !!isRequired;
      }

      const effectiveType = fieldType ?? field.fieldType;
      if (effectiveType === "select") {
        if (options !== undefined) {
          if (!Array.isArray(options) || options.length === 0) {
            return res.status(400).json({ error: "Select fields require at least one option" });
          }
          if (options.length > 20) {
            return res.status(400).json({ error: "Select fields support at most 20 options" });
          }
          const cleaned = options.map((o: any) => String(o || "").trim()).filter(Boolean);
          if (cleaned.length === 0) return res.status(400).json({ error: "Select fields require at least one option" });
          updateData.options = cleaned;
        }
      } else {
        updateData.options = null;
      }

      if (effectiveType === "calculation") {
        const rawFormula = calcFormula != null ? String(calcFormula).trim() : "";
        if (rawFormula) {
          // Formula mode (Phase 3G-7): resolve against the tenant's fields
          // (excluding self) so a self-reference resolves to UNKNOWN_FIELD.
          const tenantFields = await storage.getBookingCustomFieldsForUser(getEffectiveUserId(req));
          const refs = tenantFields
            .filter((f) => f.id !== fieldId)
            .map((f) => ({ id: f.id, name: f.name, fieldType: f.fieldType }));
          let canonical: string;
          try {
            canonical = compileFormula(rawFormula, refs).canonical;
          } catch (err: any) {
            return res.status(400).json({ error: err?.message || "Invalid formula", code: err?.code || "PARSE_ERROR" });
          }
          if (detectCalcCycle(tenantFields, fieldId, canonical)) {
            return res.status(400).json({ error: "Formula creates a circular reference", code: "CIRCULAR_REF" });
          }
          updateData.calcFormula = canonical;
          updateData.calcOperation = null;
          updateData.calcFieldAId = null;
          updateData.calcFieldBId = null;
        } else {
          const validOps = ["add", "subtract", "multiply", "divide"];
          if (!validOps.includes(calcOperation)) {
            return res.status(400).json({ error: "Calculation fields require a valid operation" });
          }
          const aId = parseInt(calcFieldAId);
          const bId = parseInt(calcFieldBId);
          if (isNaN(aId) || isNaN(bId)) {
            return res.status(400).json({ error: "Calculation fields require two referenced fields" });
          }
          if (aId === bId) {
            return res.status(400).json({ error: "Calculation fields must reference two different fields" });
          }
          const [refA, refB] = await Promise.all([
            storage.getBookingCustomField(aId),
            storage.getBookingCustomField(bId),
          ]);
          if (!refA || !refB || refA.userId !== getEffectiveUserId(req) || refB.userId !== getEffectiveUserId(req)) {
            return res.status(404).json({ error: "Referenced field not found" });
          }
          if (refA.fieldType !== "number" || refB.fieldType !== "number") {
            return res.status(400).json({ error: "Calculation fields can only reference number fields" });
          }
          if (!refA.isActive || !refB.isActive) {
            return res.status(400).json({ error: "Calculation fields can only reference active fields" });
          }
          updateData.calcOperation = calcOperation;
          updateData.calcFieldAId = aId;
          updateData.calcFieldBId = bId;
          updateData.calcFormula = null;
        }
      } else {
        updateData.calcOperation = null;
        updateData.calcFieldAId = null;
        updateData.calcFieldBId = null;
        updateData.calcFormula = null;
      }

      if (defaultValue !== undefined) {
        updateData.defaultValue = defaultValue ? String(defaultValue) : null;
      }

      const updated = await storage.updateBookingCustomField(fieldId, updateData);
      res.json(updated);
    } catch (error: any) {
      console.error("Update custom field error:", error);
      res.status(500).json({ error: "Failed to update custom field" });
    }
  });

  app.delete("/api/booking/custom-fields/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const fieldId = parseInt(req.params.id);
      if (isNaN(fieldId)) return res.status(400).json({ error: "Invalid ID" });

      const field = await storage.getBookingCustomField(fieldId);
      if (!field || field.userId !== getEffectiveUserId(req)) {
        return res.status(404).json({ error: "Custom field not found" });
      }

      await storage.softDeleteBookingCustomField(fieldId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete custom field error:", error);
      res.status(500).json({ error: "Failed to delete custom field" });
    }
  });

  // ============================================================================
  // BOOKING SHARE LINKS (Feature 3G-1 — owner management only)
  // ============================================================================

  // Create a share link (max 2 per user). Returns the plaintext token exactly once.
  app.post("/api/booking/share-links", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const parsed = schema.insertBookingShareLinkSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid input", details: parsed.error.flatten() });
      }
      const data = parsed.data;

      const slot = assignSlot(await storage.listShareLinks(effectiveUserId));
      if (slot === null) {
        return res.status(409).json({ error: "Maximum of 2 share links reached" });
      }

      const token = generateShareToken();
      const tokenHash = hashShareToken(token);
      const passwordHash = await hashPassword(data.password);

      const link = await storage.createShareLink({
        userId: effectiveUserId,
        slot,
        tokenHash,
        passwordHash,
        description: data.description ?? null,
        config: data.config,
        expiresAt: data.expiresAt ?? null,
        tokenCreatedAt: new Date(),
      });

      res.status(201).json({ link: serializeShareLink(link), token });
    } catch (error: any) {
      if (error?.code === "23505" || String(error?.message).includes("unique")) {
        return res.status(409).json({ error: "Maximum of 2 share links reached" });
      }
      console.error("Create share link error:", error);
      res.status(500).json({ error: "Failed to create share link" });
    }
  });

  // List the user's share links (never returns tokenHash or passwordHash).
  app.get("/api/booking/share-links", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const links = await storage.listShareLinks(effectiveUserId);
      res.json({ links: links.map(serializeShareLink), count: links.length, max: 2 });
    } catch (error: any) {
      console.error("List share links error:", error);
      res.status(500).json({ error: "Failed to list share links" });
    }
  });

  // Edit a share link (config/description/password/expiry/enable). Changing the
  // password bumps configVersion, which invalidates existing share sessions.
  app.patch("/api/booking/share-links/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const linkId = parseInt(req.params.id);
      if (!Number.isInteger(linkId)) return res.status(400).json({ error: "Invalid link id" });

      const link = await storage.getShareLink(linkId);
      if (!link || link.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Share link not found" });
      }

      const parsed = schema.updateBookingShareLinkSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid input", details: parsed.error.flatten() });
      }
      const data = parsed.data;

      const updates: Partial<schema.BookingShareLink> = {};
      if (data.description !== undefined) updates.description = data.description;
      if (data.config !== undefined) updates.config = data.config;
      if (data.isEnabled !== undefined) updates.isEnabled = data.isEnabled;
      if (data.expiresAt !== undefined) updates.expiresAt = data.expiresAt;
      if (data.password !== undefined) {
        updates.passwordHash = await hashPassword(data.password);
        updates.configVersion = (link.configVersion ?? 1) + 1;
      }

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: "No fields to update" });
      }

      const updated = await storage.updateShareLink(linkId, updates);
      res.json({ link: serializeShareLink(updated!) });
    } catch (error: any) {
      console.error("Update share link error:", error);
      res.status(500).json({ error: "Failed to update share link" });
    }
  });

  // Enable / disable a share link.
  app.patch("/api/booking/share-links/:id/toggle", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const linkId = parseInt(req.params.id);
      if (!Number.isInteger(linkId)) return res.status(400).json({ error: "Invalid link id" });

      const link = await storage.getShareLink(linkId);
      if (!link || link.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Share link not found" });
      }

      const updated = await storage.toggleShareLink(linkId);
      res.json({ link: serializeShareLink(updated!) });
    } catch (error: any) {
      console.error("Toggle share link error:", error);
      res.status(500).json({ error: "Failed to toggle share link" });
    }
  });

  // Hard-delete a share link (frees its slot).
  app.delete("/api/booking/share-links/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const linkId = parseInt(req.params.id);
      if (!Number.isInteger(linkId)) return res.status(400).json({ error: "Invalid link id" });

      const link = await storage.getShareLink(linkId);
      if (!link || link.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Share link not found" });
      }

      await storage.deleteShareLink(linkId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete share link error:", error);
      res.status(500).json({ error: "Failed to delete share link" });
    }
  });

  // Regenerate the token (invalidates the old link). Returns the plaintext once.
  app.post("/api/booking/share-links/:id/regenerate", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const linkId = parseInt(req.params.id);
      if (!Number.isInteger(linkId)) return res.status(400).json({ error: "Invalid link id" });

      const link = await storage.getShareLink(linkId);
      if (!link || link.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Share link not found" });
      }

      const token = generateShareToken();
      const updated = await storage.updateShareLink(linkId, {
        tokenHash: hashShareToken(token),
        tokenCreatedAt: new Date(),
      });
      res.json({ link: serializeShareLink(updated!), token });
    } catch (error: any) {
      console.error("Regenerate share link token error:", error);
      res.status(500).json({ error: "Failed to regenerate share link token" });
    }
  });

  // ============================================================================
  // WEB CHAT LINKS (Phase 4A-3a-1 — owner management only)
  //
  // One link per workflow. The plaintext token is returned by POST (create) and
  // POST .../rotate ONLY; GET/PATCH/DELETE return metadata only. There is no
  // public endpoint and no UI in this sub-phase — these routes are inert until
  // 4A-3a-2 (public backend) and 4A-3a-3 (public UI) land.
  //
  // Ownership failures are uniformly 404 (never 403) so a link's existence
  // cannot be probed across tenants — same convention as the share-link routes.
  // ============================================================================

  const webChatCreateSchema = z.object({
    label: z.string().max(255).optional().nullable(),
    expiresAt: z.union([z.null(), z.coerce.date()]).optional(),
  });

  const webChatUpdateSchema = z.object({
    isEnabled: z.boolean().optional(),
    expiresAt: z.union([z.null(), z.coerce.date()]).optional(),
  });

  // Metadata for the workflow's link (null when none). Never includes the token
  // or the token hash: the plaintext is unknowable by design, so the owner must
  // rotate to obtain the URL again.
  app.get("/api/workflows/:id/web-chat", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const workflowId = parseInt(req.params.id);
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "Invalid workflow id" });
      }

      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      const link = await storage.getWebChatLinkForWorkflow(workflowId);
      if (!link) {
        return res.json({ link: null, allowBooking: workflow.webChatBookingEnabled === true });
      }

      const stats = await storage.getWebChatLinkStats(link.id);
      res.json({
        link: { ...serializeWebChatLink(link), ...stats },
        allowBooking: workflow.webChatBookingEnabled === true,
      });
    } catch (error: any) {
      console.error("Get web chat link error:", error);
      res.status(500).json({ error: "Failed to get web chat link" });
    }
  });

  // Creates the link disabled (isEnabled=false) and returns the plaintext token
  // exactly once. The owner must PATCH isEnabled=true to go live.
  app.post("/api/workflows/:id/web-chat", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const workflowId = parseInt(req.params.id);
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "Invalid workflow id" });
      }

      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      const existing = await storage.getWebChatLinkForWorkflow(workflowId);
      if (existing) {
        return res.status(409).json({
          error: "already_exists",
          message: "A web chat link already exists for this workflow",
        });
      }

      const parsed = webChatCreateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid input", details: parsed.error.flatten() });
      }

      const { link, plaintext } = await createWebChatLink({
        userId: effectiveUserId,
        workflowId,
        label: parsed.data.label ?? null,
        expiresAt: parsed.data.expiresAt ?? null,
      });

      res.status(201).json({
        link: serializeWebChatLink(link),
        url: `${req.protocol}://${req.get("host")}/chat/${plaintext}`,
        token: plaintext,
      });
    } catch (error: any) {
      // Race backstop: the unique index on workflow_id is authoritative.
      if (error?.code === "23505" || String(error?.message).includes("unique")) {
        return res.status(409).json({
          error: "already_exists",
          message: "A web chat link already exists for this workflow",
        });
      }
      console.error("Create web chat link error:", error);
      res.status(500).json({ error: "Failed to create web chat link" });
    }
  });

  // Enable/disable, change expiry, and (4A-3b-2) toggle booking in web chat.
  // `allowBooking` targets the workflow's `web_chat_booking_enabled`, not the
  // link row, so it is validated and applied separately from the link fields.
  app.patch("/api/workflows/:id/web-chat", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const workflowId = parseInt(req.params.id);
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "Invalid workflow id" });
      }

      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      const parsed = webChatUpdateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid input", details: parsed.error.flatten() });
      }

      // Phase 4A-3b-2: booking in web chat is supported. `allowBooking` is not a
      // link field — it lives on the workflow (`web_chat_booking_enabled`), which
      // is exactly what `chat-tick.buildHostForTick` reads to decide whether to
      // attach the booking handler to the host.
      const allowBooking = req.body?.allowBooking;
      if (allowBooking !== undefined && typeof allowBooking !== "boolean") {
        return res.status(400).json({
          error: "Invalid input",
          details: { allowBooking: ["Expected boolean"] },
        });
      }

      const link = await storage.getWebChatLinkForWorkflow(workflowId);
      if (!link) {
        return res.status(404).json({ error: "Web chat link not found" });
      }

      const updates: Partial<schema.WebChatLink> = {};
      if (parsed.data.isEnabled !== undefined) updates.isEnabled = parsed.data.isEnabled;
      if (parsed.data.expiresAt !== undefined) updates.expiresAt = parsed.data.expiresAt;

      if (Object.keys(updates).length === 0 && allowBooking === undefined) {
        return res.status(400).json({ error: "No fields to update" });
      }

      if (allowBooking !== undefined) {
        await storage.updateWorkflow(workflowId, { webChatBookingEnabled: allowBooking });
      }

      if (Object.keys(updates).length > 0) {
        const updated = await storage.updateWebChatLink(link.id, updates);
        return res.json({
          link: serializeWebChatLink(updated!),
          allowBooking:
            allowBooking !== undefined ? allowBooking : workflow.webChatBookingEnabled === true,
        });
      }

      // allowBooking-only PATCH: the link itself is untouched.
      res.json({
        link: serializeWebChatLink(link),
        allowBooking: allowBooking as boolean,
      });
    } catch (error: any) {
      console.error("Update web chat link error:", error);
      res.status(500).json({ error: "Failed to update web chat link" });
    }
  });

  // Replaces the token; the old URL stops working immediately. Returns the new
  // plaintext once.
  app.post("/api/workflows/:id/web-chat/rotate", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const workflowId = parseInt(req.params.id);
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "Invalid workflow id" });
      }

      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      const result = await rotateWebChatLink(workflowId, effectiveUserId);
      if (!result) {
        return res.status(404).json({ error: "Web chat link not found" });
      }

      res.json({
        link: serializeWebChatLink(result.link),
        url: `${req.protocol}://${req.get("host")}/chat/${result.plaintext}`,
        token: result.plaintext,
      });
    } catch (error: any) {
      console.error("Rotate web chat link error:", error);
      res.status(500).json({ error: "Failed to rotate web chat link" });
    }
  });

  // Hard-delete the link. Sessions and messages cascade at the DB level.
  app.delete("/api/workflows/:id/web-chat", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const workflowId = parseInt(req.params.id);
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "Invalid workflow id" });
      }

      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      const link = await storage.getWebChatLinkForWorkflow(workflowId);
      if (!link) {
        return res.status(404).json({ error: "Web chat link not found" });
      }

      await storage.deleteWebChatLink(link.id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete web chat link error:", error);
      res.status(500).json({ error: "Failed to delete web chat link" });
    }
  });

  // ============================================================================
  // PUBLIC SHARE LINKS (Feature 3G-2 — auth + session only)
  // ============================================================================

  // Authenticate against a share link and set a short-lived share_session cookie.
  app.post("/api/public/share/:token/auth", async (req: Request, res: Response) => {
    const token = req.params.token;
    const parsed = z.object({ password: z.string().min(1).max(128) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid input" });
    }
    const password = parsed.data.password;

    const tokenHash = hashShareToken(token);
    const ip = getClientIp(req);

    // IP throttle (across all tokens)
    const ipThrottle = checkIpThrottled(ip);
    if (ipThrottle.throttled) {
      return res.status(429).set("Retry-After", String(ipThrottle.retryAfter ?? 60)).json({ error: "Too many attempts" });
    }
    recordIpAttempt(ip);

    // Per-token lockout (password brute force)
    const lock = checkTokenLocked(tokenHash);
    if (lock.locked) {
      return res.status(429).set("Retry-After", String(lock.retryAfter ?? 60)).json({ error: "Too many attempts" });
    }

    const link = await storage.getShareLinkByTokenHash(tokenHash);
    if (!link || !link.isEnabled || (link.expiresAt && link.expiresAt.getTime() <= Date.now())) {
      // Timing-equalize so "missing/disabled/expired" is indistinguishable from
      // a valid token (spends the same ~100ms bcrypt cost).
      await timingEqualizeCompare(password);
      return res.status(404).json({ error: "Share link not found" });
    }

    const ok = await comparePassword(password, link.passwordHash);
    if (!ok) {
      recordTokenFailure(tokenHash);
      return res.status(401).json({ error: "Incorrect password" });
    }

    recordTokenSuccess(tokenHash);

    // Throttled lastAccessedAt (at most once per hour).
    const last = link.lastAccessedAt ? new Date(link.lastAccessedAt).getTime() : 0;
    if (Date.now() - last > 60 * 60 * 1000) {
      await storage.updateShareLink(link.id, { lastAccessedAt: new Date() });
    }

    const session = signShareSession(link.id, link.configVersion);
    res.cookie("share_session", session, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
      maxAge: 12 * 60 * 60 * 1000,
    });

    res.json({ ok: true });
  });

  // Clear the share_session cookie. No auth required — idempotent and safe to
  // call regardless of session state (a visitor with a valid session for a link
  // that was just disabled/expired should still be able to end their session).
  app.post("/api/public/share/:token/logout", (_req: Request, res: Response) => {
    res.clearCookie("share_session", {
      path: "/",
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
    });
    res.json({ ok: true });
  });

  // Public bookings list (projected to the link's permitted fields).
  app.get("/api/public/share/:token/bookings", requireShareSession, async (req: ShareRequest, res: Response) => {
    try {
      const link = req.shareLink!;
      const page = Math.max(1, parseInt(String(req.query.page)) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(String(req.query.pageSize)) || 50));

      const rows = await getShareBookingsForLink(link);
      const count = rows.length;
      const start = (page - 1) * pageSize;
      const paged = rows.slice(start, start + pageSize);

      const customFields = await storage.getBookingCustomFieldsForUser(link.userId);
      const customFieldNames: Record<number, string> = {};
      const customFieldTypes: Record<number, string> = {};
      const customFieldOptions: Record<number, string[]> = {};
      for (const f of customFields) {
        customFieldNames[f.id] = f.name;
        customFieldTypes[f.id] = f.fieldType;
        customFieldOptions[f.id] = f.options ?? [];
      }
      const customFieldOrder = [...customFields]
        .sort((a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id))
        .map((f) => f.id);

      res.json({
        bookings: paged.map((b) => projectBooking(b, link.config)),
        count,
        page,
        pageSize,
        config: link.config,
        today: todayInBahrain(),
        customFieldNames,
        customFieldTypes,
        customFieldOptions,
        customFieldOrder,
      });
    } catch (error: any) {
      console.error("Public share bookings error:", error);
      res.status(500).json({ error: "Failed to fetch bookings" });
    }
  });

  // Public CSV export — same rows + columns as the JSON list (cap 5000).
  app.get("/api/public/share/:token/bookings.csv", requireShareSession, async (req: ShareRequest, res: Response) => {
    try {
      const link = req.shareLink!;
      const rows = await getShareBookingsForLink(link);
      const MAX = 5000;
      const truncated = rows.length > MAX;
      const sliced = rows.slice(0, MAX);

      const customFields = await storage.getBookingCustomFieldsForUser(link.userId);
      const customFieldNames: Record<number, string> = {};
      for (const f of customFields) customFieldNames[f.id] = f.name;
      const customFieldOrder = [...customFields]
        .sort((a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id))
        .map((f) => f.id);

      const projected = sliced.map((b) => projectBooking(b, link.config));
      const header = buildCsvHeader(link.config, customFieldNames, customFieldOrder);
      const lines = projected.map((p) => buildCsvRow(p, link.config, customFieldOrder));
      let body = "\uFEFF" + header + "\n" + lines.join("\n");
      if (truncated) body += '\n"# truncated at 5000 rows"';

      const filename = `bookings-${link.id}-${todayInBahrain()}.csv`;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      if (truncated) {
        res.setHeader("X-Truncated", "true");
        res.setHeader("X-Truncated-At", String(MAX));
      }
      res.send(body);
    } catch (error: any) {
      console.error("Public share CSV error:", error);
      res.status(500).json({ error: "Failed to export bookings" });
    }
  });

  // Public edit — only fields with "write" permission are accepted.
  app.patch("/api/public/share/:token/bookings/:id", requireShareSession, async (req: ShareRequest, res: Response) => {
    try {
      const link = req.shareLink!;
      const ip = getClientIp(req);

      const throttle = checkWriteThrottled(link.id);
      if (throttle.throttled) {
        return res.status(429).set("Retry-After", String(throttle.retryAfter ?? 60)).json({ error: "Too many writes" });
      }
      recordWrite(link.id);

      const bookingId = parseInt(req.params.id);
      if (!Number.isInteger(bookingId)) return res.status(400).json({ error: "Invalid booking id" });

      const booking = await resolveShareBookingInScope(link, bookingId);
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      if (!link.config.allowedActions.edit) {
        return res.status(403).json({ error: "Editing not permitted" });
      }

      const body = req.body && typeof req.body === "object" ? req.body : {};
      const perms = link.config.fieldPermissions || {};
      const updates: Partial<schema.Booking> = {};
      const customUpdates: Array<{ fieldId: number; value: string }> = [];
      const changedFields: string[] = [];

      const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
      const TIME_RE = /^\d{2}:\d{2}$/;
      const permKeyFor = (key: string): string => {
        if (key === "endDayStartTime" || key === "endDayEndTime") return "endDayTime";
        return key;
      };

      // Calculation fields are read-only (computed, never stored). Hoisted so we
      // fetch the definitions once, not per body key.
      const customFieldDefs = await storage.getBookingCustomFieldsForUser(link.userId);
      const calcIds = new Set(customFieldDefs.filter((f) => f.fieldType === "calculation").map((f) => f.id));

      for (const [key, raw] of Object.entries(body)) {
        if (key === "service" || key === "provider") {
          return res.status(400).json({ error: "Field is read-only" });
        }
        if (key === "status") {
          return res.status(400).json({ error: "Use cancel/confirm endpoints to change status" });
        }
        const permKey = key.startsWith("custom:") ? key : permKeyFor(key);
        if ((perms[permKey] ?? "hidden") !== "write") {
          return res.status(400).json({ error: `Field not writable: ${key}` });
        }

        if (key === "slotDate") {
          if (typeof raw !== "string" || !DATE_RE.test(raw)) return res.status(400).json({ error: "Invalid slotDate" });
          updates.slotDate = raw;
        } else if (key === "endDate") {
          if (raw === null) updates.endDate = null;
          else { if (typeof raw !== "string" || !DATE_RE.test(raw)) return res.status(400).json({ error: "Invalid endDate" }); updates.endDate = raw; }
        } else if (key === "startTime") {
          if (typeof raw !== "string" || !TIME_RE.test(raw)) return res.status(400).json({ error: "Invalid startTime" });
          updates.startTime = raw;
        } else if (key === "endTime") {
          if (typeof raw !== "string" || !TIME_RE.test(raw)) return res.status(400).json({ error: "Invalid endTime" });
          updates.endTime = raw;
        } else if (key === "endDayStartTime") {
          if (raw === null) updates.endDayStartTime = null;
          else { if (typeof raw !== "string" || !TIME_RE.test(raw)) return res.status(400).json({ error: "Invalid endDayStartTime" }); updates.endDayStartTime = raw; }
        } else if (key === "endDayEndTime") {
          if (raw === null) updates.endDayEndTime = null;
          else { if (typeof raw !== "string" || !TIME_RE.test(raw)) return res.status(400).json({ error: "Invalid endDayEndTime" }); updates.endDayEndTime = raw; }
        } else if (key === "bookingLabel") {
          updates.bookingLabel = raw === null ? null : String(raw);
        } else if (key === "customerName") {
          updates.customerName = raw === null ? null : String(raw);
        } else if (key === "customerPhone") {
          if (typeof raw !== "string" || !raw.trim()) return res.status(400).json({ error: "customerPhone required" });
          updates.customerPhone = raw;
        } else if (key.startsWith("custom:")) {
          const fieldId = parseInt(key.slice("custom:".length), 10);
          if (!Number.isInteger(fieldId)) return res.status(400).json({ error: `Invalid field: ${key}` });
          // Reject writes to computed (calculation) fields.
          if (calcIds.has(fieldId)) return res.status(400).json({ error: `Field is read-only: ${key}` });
          customUpdates.push({ fieldId, value: raw === null ? "" : String(raw) });
        } else {
          return res.status(400).json({ error: `Unknown field: ${key}` });
        }
        changedFields.push(key);
      }

      if (changedFields.length === 0) {
        return res.status(400).json({ error: "No fields to update" });
      }

      // Availability check when any scheduling field changed.
      const timeChanged = ["slotDate", "endDate", "startTime", "endTime", "endDayStartTime", "endDayEndTime"]
        .some((k) => k in updates);
      if (timeChanged) {
        const newSlotDate = updates.slotDate ?? booking.slotDate;
        const newStartTime = updates.startTime ?? booking.startTime;
        const newEndTime = updates.endTime ?? booking.endTime;
        const newEndDate = updates.endDate !== undefined ? updates.endDate : booking.endDate;
        const newEndDayStartTime = updates.endDayStartTime !== undefined ? updates.endDayStartTime : booking.endDayStartTime;
        const newEndDayEndTime = updates.endDayEndTime !== undefined ? updates.endDayEndTime : booking.endDayEndTime;
        const overlap = await storage.checkBookingOverlap(
          booking.staffId, newSlotDate, newStartTime, newEndTime,
          link.userId, bookingId,
          newEndDate ?? undefined, newEndDayStartTime ?? undefined, newEndDayEndTime ?? undefined,
        );
        if (!overlap.available) {
          return res.status(409).json({ error: "Slot not available" });
        }
      }

      const updated = await storage.updateBooking(bookingId, updates);
      if (customUpdates.length > 0) {
        await storage.mergeBookingCustomFieldValues(bookingId, customUpdates);
      }

      await storage.createAuditLog({
        actorUserId: link.userId,
        targetType: "booking",
        targetId: bookingId,
        action: "third_party_edit",
        meta: { linkId: link.id, changedFields },
        ip,
      });

      const [reEnriched] = await enrichBookingsForUser(link.userId, [updated!]);
      res.json({ booking: projectBooking(reEnriched, link.config) });
    } catch (error: any) {
      console.error("Public share edit error:", error);
      res.status(500).json({ error: "Failed to update booking" });
    }
  });

  // Public cancel.
  app.post("/api/public/share/:token/bookings/:id/cancel", requireShareSession, async (req: ShareRequest, res: Response) => {
    try {
      const link = req.shareLink!;
      const ip = getClientIp(req);

      const throttle = checkWriteThrottled(link.id);
      if (throttle.throttled) return res.status(429).set("Retry-After", String(throttle.retryAfter ?? 60)).json({ error: "Too many writes" });
      recordWrite(link.id);

      const bookingId = parseInt(req.params.id);
      if (!Number.isInteger(bookingId)) return res.status(400).json({ error: "Invalid booking id" });

      const booking = await resolveShareBookingInScope(link, bookingId);
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      if (!link.config.allowedActions.cancel) return res.status(403).json({ error: "Cancelling not permitted" });
      if (booking.status === "cancelled") return res.status(400).json({ error: "Already cancelled" });

      const updated = await storage.updateBooking(bookingId, { status: "cancelled" });
      await storage.createAuditLog({
        actorUserId: link.userId, targetType: "booking", targetId: bookingId,
        action: "third_party_cancel", meta: { linkId: link.id }, ip,
      });

      const [reEnriched] = await enrichBookingsForUser(link.userId, [updated!]);
      res.json({ booking: projectBooking(reEnriched, link.config) });
    } catch (error: any) {
      console.error("Public share cancel error:", error);
      res.status(500).json({ error: "Failed to cancel booking" });
    }
  });

  // Public confirm.
  app.post("/api/public/share/:token/bookings/:id/confirm", requireShareSession, async (req: ShareRequest, res: Response) => {
    try {
      const link = req.shareLink!;
      const ip = getClientIp(req);

      const throttle = checkWriteThrottled(link.id);
      if (throttle.throttled) return res.status(429).set("Retry-After", String(throttle.retryAfter ?? 60)).json({ error: "Too many writes" });
      recordWrite(link.id);

      const bookingId = parseInt(req.params.id);
      if (!Number.isInteger(bookingId)) return res.status(400).json({ error: "Invalid booking id" });

      const booking = await resolveShareBookingInScope(link, bookingId);
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      if (!link.config.allowedActions.confirm) return res.status(403).json({ error: "Confirming not permitted" });
      if (booking.status === "confirmed") return res.status(400).json({ error: "Already confirmed" });

      const updated = await storage.updateBooking(bookingId, { status: "confirmed" });
      await storage.createAuditLog({
        actorUserId: link.userId, targetType: "booking", targetId: bookingId,
        action: "third_party_confirm", meta: { linkId: link.id }, ip,
      });

      const [reEnriched] = await enrichBookingsForUser(link.userId, [updated!]);
      res.json({ booking: projectBooking(reEnriched, link.config) });
    } catch (error: any) {
      console.error("Public share confirm error:", error);
      res.status(500).json({ error: "Failed to confirm booking" });
    }
  });

  // ============================================================================
  // PUBLIC WEB CHAT (Phase 4A-3a-2 — visitor-facing backend)
  //
  // Capability model: the URL token authorises *creating* a session; the
  // `chat_session` cookie (30d JWT, HttpOnly) authenticates everything after.
  // A leaked URL therefore yields a fresh empty session, never someone else's
  // transcript. `requireChatSession` re-validates session + link + workflow on
  // every request, so disable/expire/end/deactivate take effect immediately.
  //
  // Every response body here is a fixed public projection: no nodeId, no cursor,
  // no context, no stopReason, no error strings from the flow runner.
  // ============================================================================

  /**
   * AC #12: an ENDED session answers 410 Gone, not 401. `requireChatSession` (a
   * frozen 4A-3a-1 file) reports 401 for ended sessions, so this runs in front of
   * it and handles only the ended case; everything else falls through to the
   * middleware unchanged. Costs one indexed primary-key read per request.
   */
  const chatGoneIfEnded = async (req: Request, res: Response, next: any) => {
    const token = req.cookies?.[CHAT_SESSION_COOKIE];
    const payload = token ? verifyChatSession(token) : null;
    if (!payload) return next(); // no/invalid cookie → requireChatSession decides (401)

    try {
      const session = await storage.getWebChatSession(payload.sessionId);
      if (session && (session.status !== "active" || session.endedAt != null)) {
        clearChatSessionCookie(res);
        return res.status(410).json({ error: "Session ended" });
      }
    } catch {
      // Fall through: a lookup failure must not become a 410 for a live session.
    }
    next();
  };

  const chatMessageSchema = z.object({
    type: z.enum(["text", "button"]),
    text: z.string().min(1).max(2000).optional(),
    buttonId: z.string().min(1).max(256).optional(),
    clientMsgId: z.string().min(8).max(64),
  }).refine(
    (value) => (value.type === "text" ? !!value.text : !!value.buttonId),
    { message: "text is required for text input and buttonId for button input" }
  );

  // ── 1. Bootstrap (create) or replay a visitor session ─────────────────────
  // 201 = new session created; 200 = existing cookie reused (transcript replayed).
  app.post("/api/public/chat/:token/session", async (req: Request, res: Response) => {
    try {
      const ip = getClientIp(req);

      const ipThrottle = checkIpSessionThrottled(ip);
      if (ipThrottle.throttled) {
        return res
          .status(429)
          .set("Retry-After", String(ipThrottle.retryAfter ?? 60))
          .json({ error: "Too many sessions", bucket: ipThrottle.bucket });
      }

      const cookieToken = req.cookies?.[CHAT_SESSION_COOKIE];
      const existingPayload = cookieToken ? verifyChatSession(cookieToken) : null;

      const result = await bootstrapSession(
        req.params.token,
        ip,
        String(req.get("user-agent") || ""),
        existingPayload
      );

      if (!result.ok) {
        // 404 = missing/disabled/expired link (single failure branch);
        // 503 = the link is fine but the owner deactivated the workflow.
        if (result.reason === "workflow_inactive") {
          return res.status(503).json({ error: "Chat unavailable" });
        }
        return res.status(404).json({ error: "Chat unavailable" });
      }

      // Only a genuine new session consumes the per-IP budget.
      if (result.created) recordIpSession(ip);

      res.cookie(
        CHAT_SESSION_COOKIE,
        signChatSession({
          sessionId: result.session.id,
          linkId: result.link.id,
          workflowId: result.workflow.id,
        }),
        chatSessionCookieOptions()
      );

      return res.status(result.created ? 201 : 200).json({
        sessionId: result.session.id,
        startedAt: new Date(result.session.startedAt).toISOString(),
        expiresAt: result.link.expiresAt ? new Date(result.link.expiresAt).toISOString() : null,
        messages: result.initialMessages,
        status: result.state.status,
        awaiting: result.state.awaiting,
        meta: {
          workflowName: result.workflow.name,
          linkLabel: result.link.label,
        },
        serverTime: new Date().toISOString(),
      });
    } catch (error: any) {
      console.error("Web chat bootstrap error:", error);
      return res.status(500).json({ error: "Chat unavailable" });
    }
  });

  // ── 2. Reload: session metadata + last 200 messages ───────────────────────
  app.get("/api/public/chat/session", requireChatSession, async (req: ChatRequest, res: Response) => {
    try {
      const { session, workflow } = req.chatSession!;
      const { messages, state } = await getRecentMessages(session, workflow, 200);

      return res.json({
        sessionId: session.id,
        startedAt: new Date(session.startedAt).toISOString(),
        expiresAt: req.chatSession!.link.expiresAt
          ? new Date(req.chatSession!.link.expiresAt).toISOString()
          : null,
        messages,
        status: state.status,
        awaiting: state.awaiting,
        canRestart: session.status === "active" && session.endedAt == null,
        meta: {
          workflowName: workflow.name,
          linkLabel: req.chatSession!.link.label,
        },
        serverTime: new Date().toISOString(),
      });
    } catch (error: any) {
      console.error("Web chat session read error:", error);
      return res.status(500).json({ error: "Chat unavailable" });
    }
  });

  // ── 3. Send a visitor message ─────────────────────────────────────────────
  app.post("/api/public/chat/session/message", requireChatSession, chatGoneIfEnded, async (req: ChatRequest, res: Response) => {
    try {
      const { session, link, workflow } = req.chatSession!;

      const throttle = checkMessageThrottled(session.id, workflow.id);
      if (throttle.throttled) {
        return res
          .status(429)
          .set("Retry-After", String(throttle.retryAfter ?? 60))
          .json({ error: "Too many messages", bucket: throttle.bucket });
      }

      if (Buffer.byteLength(JSON.stringify(req.body ?? {})) > 16 * 1024) {
        return res.status(413).json({ error: "Payload too large" });
      }

      const parsed = chatMessageSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid input", details: parsed.error.flatten() });
      }

      recordMessage(session.id, workflow.id);

      const result = await handleChatMessage(session, link, workflow, parsed.data);

      if (!result.ok) {
        if (result.reason === "busy") {
          return res.status(409).set("Retry-After", "1").json({ error: "busy" });
        }
        if (result.reason === "not_awaiting_text") {
          return res.status(409).json({ error: "not_awaiting_text" });
        }
        if (result.reason === "button_not_routed") {
          return res.status(400).json({ error: "button_not_routed" });
        }
        return res.status(409).json({ error: "not_ready" });
      }

      return res.json({
        messages: result.messages,
        status: result.state.status,
        awaiting: result.state.awaiting,
        serverTime: new Date().toISOString(),
      });
    } catch (error: any) {
      console.error("Web chat message error:", error);
      return res.status(500).json({ error: "Chat unavailable" });
    }
  });

  // ── 4. Poll for messages after a monotonic id ─────────────────────────────
  app.get("/api/public/chat/session/messages", requireChatSession, chatGoneIfEnded, async (req: ChatRequest, res: Response) => {
    try {
      const { session, workflow } = req.chatSession!;

      const throttle = checkPollThrottled(session.id);
      if (throttle.throttled) {
        return res
          .status(429)
          .set("Retry-After", String(throttle.retryAfter ?? 60))
          .json({ error: "Too many polls", bucket: throttle.bucket });
      }

      const sinceId = Math.max(0, parseInt(String(req.query.sinceId ?? "0"), 10) || 0);
      const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? "50"), 10) || 50));

      recordPoll(session.id);

      const { messages, nextSinceId, state } = await getChatMessages(
        session,
        workflow,
        sinceId,
        limit
      );

      return res.json({
        messages,
        nextSinceId,
        status: state.status,
        awaiting: state.awaiting,
        serverTime: new Date().toISOString(),
      });
    } catch (error: any) {
      console.error("Web chat poll error:", error);
      return res.status(500).json({ error: "Chat unavailable" });
    }
  });

  // ── 5. Restart: preserve transcript, reset context/cursor, re-run entry ───
  app.post("/api/public/chat/session/restart", requireChatSession, chatGoneIfEnded, async (req: ChatRequest, res: Response) => {
    try {
      const { session, link, workflow } = req.chatSession!;

      const throttle = checkRestartThrottled(session.id);
      if (throttle.throttled) {
        return res
          .status(429)
          .set("Retry-After", String(throttle.retryAfter ?? 60))
          .json({ error: "Too many restarts", bucket: throttle.bucket });
      }

      recordRestart(session.id);

      const result = await restartChatSession(session, link, workflow);
      if (!result.ok) {
        return res.status(409).set("Retry-After", "1").json({ error: "busy" });
      }

      return res.json({
        messages: result.messages,
        status: result.state.status,
        awaiting: result.state.awaiting,
        serverTime: new Date().toISOString(),
      });
    } catch (error: any) {
      console.error("Web chat restart error:", error);
      return res.status(500).json({ error: "Chat unavailable" });
    }
  });

  // ── 6. End: NO requireChatSession — a double-end or end-after-expiry must
  //       still clear the cookie. Verifies the JWT only; always 200 (AC #12).
  app.post("/api/public/chat/session/end", async (req: Request, res: Response) => {
    try {
      const token = req.cookies?.[CHAT_SESSION_COOKIE];
      const payload = token ? verifyChatSession(token) : null;

      if (payload) {
        try {
          const session = await storage.getWebChatSession(payload.sessionId);
          if (session) await endChatSession(session);
        } catch (endError: any) {
          // Best-effort: the cookie must be cleared even if the row is gone.
          console.error("Web chat end error:", endError?.message || endError);
        }
      }
    } catch (error: any) {
      console.error("Web chat end error:", error);
    }

    clearChatSessionCookie(res);
    return res.json({ ok: true });
  });

  // ============================================================================
  // WORKFLOWS
  // ============================================================================

  // Get workflows
  app.get("/api/workflows", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const workflows = await storage.getWorkflowsForUser(effectiveUserId);
      res.json(workflows);
    } catch (error: any) {
      console.error("Get workflows error:", error);
      res.status(500).json({ error: "Failed to fetch workflows" });
    }
  });

  // Create workflow
  app.post("/api/workflows", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      // Validate request body
      const validationResult = insertWorkflowSchema.extend({ userId: z.number() }).safeParse({
        ...req.body,
        userId: effectiveUserId,
      });

      if (!validationResult.success) {
        return res.status(400).json({ 
          error: "Validation failed", 
          details: validationResult.error.flatten() 
        });
      }

      const { name, definitionJson } = validationResult.data;

      // Phase 4A-1: validate the new node types' configs only. Errors block.
      const workflowIssues = validateWorkflowNodeConfigs(definitionJson);
      const workflowErrors = workflowIssues.filter((issue) => issue.level === 'error');
      if (workflowErrors.length > 0) {
        return res.status(400).json({
          error: "Workflow validation failed",
          details: workflowErrors,
        });
      }
      workflowIssues
        .filter((issue) => issue.level === 'warning')
        .forEach((issue) => console.warn(`[Workflow validation] ${issue.nodeId}: ${issue.message}`));

      const workflow = await storage.createWorkflow({
        userId: effectiveUserId,
        name,
        definitionJson: definitionJson || {},
      });

      res.json(workflow);
    } catch (error: any) {
      console.error("Create workflow error:", error);
      res.status(500).json({ error: "Failed to create workflow" });
    }
  });

  // Update workflow
  app.put("/api/workflows/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const workflowId = parseInt(req.params.id);
      const workflow = await storage.getWorkflow(workflowId);

      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      // Validate request body
      const updateSchema = z.object({
        name: z.string().min(1).optional(),
        definitionJson: z.record(z.any()).optional(),
        entryNodeId: z.string().optional().nullable(),
        captureLead: z.boolean().optional(),
      });

      const validationResult = updateSchema.safeParse(req.body);
      if (!validationResult.success) {
        return res.status(400).json({ 
          error: "Validation failed", 
          details: validationResult.error.flatten() 
        });
      }

      const { name, definitionJson, entryNodeId, captureLead } = validationResult.data;

      // Phase 4A-1: validate the new node types' configs only. Errors block;
      // warnings (including unsupported entry node types) are logged and allowed.
      if (definitionJson !== undefined) {
        const workflowIssues = validateWorkflowNodeConfigs(definitionJson, entryNodeId);
        const workflowErrors = workflowIssues.filter((issue) => issue.level === 'error');
        if (workflowErrors.length > 0) {
          return res.status(400).json({
            error: "Workflow validation failed",
            details: workflowErrors,
          });
        }
        workflowIssues
          .filter((issue) => issue.level === 'warning')
          .forEach((issue) => console.warn(`[Workflow validation] ${issue.nodeId}: ${issue.message}`));
      }

      const updated = await storage.updateWorkflow(workflowId, {
        name,
        definitionJson,
        entryNodeId,
        ...(captureLead !== undefined ? { captureLead } : {}),
      });

      res.json(updated);
    } catch (error: any) {
      console.error("Update workflow error:", error);
      res.status(500).json({ error: "Failed to update workflow" });
    }
  });

  // Delete workflow
  app.delete("/api/workflows/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const workflowId = parseInt(req.params.id);
      const workflow = await storage.getWorkflow(workflowId);

      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      await storage.deleteWorkflow(workflowId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete workflow error:", error);
      res.status(500).json({ error: "Failed to delete workflow" });
    }
  });

  // Toggle workflow active status
  app.patch("/api/workflows/:id/toggle-active", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const workflowId = parseInt(req.params.id);
      const workflow = await storage.getWorkflow(workflowId);

      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      const { isActive } = req.body;
      if (typeof isActive !== 'boolean') {
        return res.status(400).json({ error: "isActive must be a boolean" });
      }

      const updated = await storage.updateWorkflow(workflowId, { isActive });
      res.json(updated);
    } catch (error: any) {
      console.error("Toggle workflow active error:", error);
      res.status(500).json({ error: "Failed to toggle workflow status" });
    }
  });

  // Handover: apply a label / assign an agent / route to a department / resolve
  // a conversation in one transaction. Shared by the Workflow "Handover" node.
  app.post("/api/workflows/handover", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = getEffectiveUserId(req);
      const phone = String(req.body?.phone ?? "").trim();
      if (!phone) return res.status(400).json({ error: "phone is required" });

      const channelId = Number(req.body?.channelId);
      if (!Number.isInteger(channelId) || channelId <= 0) {
        return res.status(400).json({ error: "channelId is required" });
      }

      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== userId) {
        return res.status(404).json({ error: "Channel not found" });
      }

      const result = await applyHandover(userId, channel.id, phone, {
        labelId: req.body?.labelId,
        agentId: req.body?.agentId,
        departmentId: req.body?.departmentId,
        branchId: req.body?.branchId,
        resolved: req.body?.resolved === true,
      });

      res.json({ success: true, ...result });
    } catch (error: any) {
      if (error instanceof HandoverError) {
        return res.status(400).json({ error: error.message });
      }
      console.error("[Handover] error:", error);
      res.status(500).json({ error: "Failed to apply handover" });
    }
  });

  // Update workflow label management settings
  app.patch("/api/workflows/:id/label-settings", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const workflowId = parseInt(req.params.id);
      const workflow = await storage.getWorkflow(workflowId);

      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      const { labelManagementEnabled } = req.body;
      if (typeof labelManagementEnabled !== 'boolean') {
        return res.status(400).json({ error: "labelManagementEnabled must be a boolean" });
      }
      
      // Check if label management is enabled at plan level
      const subscription = await storage.getActiveSubscriptionForUser(effectiveUserId);
      if (subscription) {
        const plan = await storage.getPlan(subscription.planId);
        if (!plan || !(plan as any).labelManagementEnabled) {
          return res.status(403).json({ error: "Label management feature is not available in your current plan." });
        }
      } else {
        return res.status(403).json({ error: "Active subscription required to enable label management." });
      }
      
      // Check if admin has allowed label management for this user
      const user = await storage.getUser(effectiveUserId);
      if (!user?.labelManagementAllowed) {
        return res.status(403).json({ error: "Label management is not allowed for your account. Contact your administrator." });
      }
      
      // Auto-sync labels if enabling and labels not yet configured
      if (labelManagementEnabled && (!user.chatbotLabelId || !user.inquiryLabelId)) {
        // Get an active channel with token for this user
        const userChannels = await storage.getChannelsForUser(effectiveUserId);
        const activeChannel = userChannels.find(c => c.whapiChannelToken && c.authStatus === 'AUTHORIZED');
        
        if (activeChannel?.whapiChannelToken) {
          console.log(`[Label Management] Auto-syncing labels for user ${effectiveUserId}`);
          const { initializeUserLabels } = await import("./whapi");
          const { chatbotLabelId, inquiryLabelId } = await initializeUserLabels(
            activeChannel.whapiChannelToken,
            user.chatbotLabelName || "Chatbot",
            user.inquiryLabelName || "Inquiries",
            { userId: effectiveUserId, channelId: activeChannel.id }
          );
          
          // Save the label IDs to user
          await storage.updateUser(effectiveUserId, {
            chatbotLabelId,
            inquiryLabelId,
          });
          console.log(`[Label Management] Auto-synced labels - Chatbot: ${chatbotLabelId}, Inquiries: ${inquiryLabelId}`);
        }
      }

      const updated = await storage.updateWorkflow(workflowId, { labelManagementEnabled });
      res.json(updated);
    } catch (error: any) {
      console.error("Update workflow label settings error:", error);
      res.status(500).json({ error: "Failed to update workflow label settings" });
    }
  });

  // Test send workflow node message
  app.post("/api/workflows/test-message", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { nodeType, config, phone, channelId } = req.body;

      if (!phone || !nodeType || !config || !channelId) {
        return res.status(400).json({ error: "Missing required fields" });
      }

      // Get the specified channel
      const effectiveUserId = getEffectiveUserId(req);
      const channel = await storage.getChannel(channelId);

      if (!channel || channel.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Channel not found" });
      }

      if (channel.status !== 'ACTIVE' || channel.authStatus !== 'AUTHORIZED') {
        return res.status(400).json({ error: "Channel must be active and authorized to send messages" });
      }

      // Build and send WHAPI interactive message based on node type
      const result = await messaging.sendMessage(channel, phone, { kind: "node", nodeType, config });

      res.json({ success: true, messageId: result.messageId });
    } catch (error: any) {
      console.error("Test message error:", error);
      res.status(500).json({ error: error.message || "Failed to send test message" });
    }
  });

  // Phase 4A-2b — sandbox tick. Stateless: the client sends the draft graph +
  // cursor + context on every tick. No conversation_states / sent_messages /
  // workflow_executions writes; no Whapi sends.
  // Phase 4A-2d — booking nodes are executed by a MOCK handler (synthetic
  // services/providers/slots; nothing is persisted, no row is ever created).
  // Booking sub-flow responses are dispatched before the normal button/text
  // routing via dispatchSandboxBookingTick().
  app.post("/api/workflows/:id/sandbox-tick", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const workflowId = parseInt(req.params.id);
      const workflow = await storage.getWorkflow(workflowId);

      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      const { throttled, retryAfter } = checkSandboxThrottled(effectiveUserId);
      if (throttled) {
        return res.status(429).json({ error: "Too many sandbox ticks", retryAfter });
      }

      if (Buffer.byteLength(JSON.stringify(req.body ?? {})) > 400 * 1024) {
        return res.status(413).json({ error: "Payload too large" });
      }

      const parsed = sandboxTickSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      }
      recordSandboxTick(effectiveUserId);

      const body = parsed.data;
      const definition = {
        nodes: Array.isArray(body.definitionJson?.nodes) ? body.definitionJson.nodes : [],
        edges: Array.isArray(body.definitionJson?.edges) ? body.definitionJson.edges : [],
      };

      const { host, messages, aiTraces, drainBookingTrace } = buildSandboxHost({
        httpMode: body.httpMode,
        aiMode: body.aiMode,
        userId: effectiveUserId,
        workflowId,
        maxSteps: body.maxSteps,
        lastText: body.input.text,
        definition,
        // AI Agent nodes are plan-gated even in the Live Chat test panel.
        aiStudioAllowed: () => resolveAiStudioAccess(effectiveUserId),
      });

      // Increment E — optionally persist this tick's AI trace to
      // `workflow_executions` so the KPI tab can read Live Chat conversations.
      const sessionKey = body.saveExecution
        ? `sandbox_${String(body.sessionId || "anon").replace(/[^a-zA-Z0-9_-]/g, "")}`
        : null;
      const messageType = body.input.type === "button" ? "button_reply" : "text";
      const persistAiTrace = async () => {
        if (!sessionKey) return;
        const trace = aiTraces.length > 0 ? aiTraces[aiTraces.length - 1] : null;
        if (!trace) return;
        try {
          await db.insert(workflowExecutions).values({
            workflowId,
            phone: sessionKey,
            channel: "sandbox",
            messageType,
            triggerData: { channel: "sandbox", aiTrace: trace },
            responsesSent: [],
            status: "SUCCESS",
          });
        } catch (error: any) {
          console.error("[Sandbox] persist execution failed:", error?.message || error);
        }
      };

      // ── start ──────────────────────────────────────────────────────────
      if (body.input.type === "start") {
        const startNodeId = resolveSandboxStartNode(definition, body.entryNodeId);

        // Null-start short-circuit: returns 'done'/'no_next_node' directly, NOT via
        // assembleSandboxResponse, because the runner would return 'done' with no
        // stopReason for a null start node. Do not refactor this into the assembler.
        if (!startNodeId) {
          return res.json({
            status: "done",
            stopReason: "no_next_node",
            cursor: null,
            context: body.context,
            messages: [],
            awaiting: null,
            trace: [],
            steps: 0,
            error: null,
            aiTraces: [],
          });
        }

        const result = await runFlow({ definition, startNodeId, context: body.context, host });
        await persistAiTrace();
        return res.json(
          assembleSandboxResponse(result, definition, messages, drainBookingTrace(), aiTraces)
        );
      }

      // ── button ─────────────────────────────────────────────────────────
      if (body.input.type === "button") {
        const buttonId = body.input.buttonId;
        if (!buttonId) {
          return res.status(400).json({ error: "buttonId required for button input" });
        }

        // 4A-2d: booking sub-flow steps (service/provider/slot/reschedule picks)
        // are not graph edges — they are answered by the mock state machine.
        const bookingTick = dispatchSandboxBookingTick({
          definition,
          context: body.context,
          cursor: body.cursor ?? null,
          input: { type: "button", buttonId },
          messages,
        });

        if (bookingTick.handled) {
          if ("resumeFrom" in bookingTick) {
            const result = await runFlow({
              definition,
              startNodeId: bookingTick.resumeFrom,
              context: bookingTick.context,
              host,
            });
            await persistAiTrace();
            return res.json(
              assembleSandboxResponse(result, definition, messages, [
                ...bookingTick.trace,
                ...drainBookingTrace(),
              ], aiTraces)
            );
          }
          return res.json(bookingTick.response);
        }

        const route = resolveButtonRoute(definition, buttonId, body.cursor ?? undefined);
        if (!route) {
          return res.status(400).json({ error: "button_not_routed" });
        }

        // CAPTURE SETTINGS: mirror a clicked option into its configured workflow
        // variable before the destination node renders (so {{service}},
        // {{provider}}, ... resolve in downstream templates).
        const captureResult = applyButtonCapture(body.context, definition, route, buttonId);

        const result = await runFlow({
          definition,
          startNodeId: route.nodeId,
          context: captureResult.context,
          host,
          userMessage: route.kind === "ai" ? route.title : undefined,
        });
        await persistAiTrace();
        return res.json(
          assembleSandboxResponse(result, definition, messages, drainBookingTrace(), aiTraces)
        );
      }

      // ── text ───────────────────────────────────────────────────────────
      // 4A-2d: booking name / custom-question answers are consumed by the mock
      // state machine before the input.text capture path is considered.
      const textBookingTick = dispatchSandboxBookingTick({
        definition,
        context: body.context,
        cursor: body.cursor ?? null,
        input: { type: "text", text: body.input.text },
        messages,
      });

      if (textBookingTick.handled) {
        if ("resumeFrom" in textBookingTick) {
          const result = await runFlow({
            definition,
            startNodeId: textBookingTick.resumeFrom,
            context: textBookingTick.context,
            host,
          });
          await persistAiTrace();
          return res.json(
            assembleSandboxResponse(result, definition, messages, [
              ...textBookingTick.trace,
              ...drainBookingTrace(),
            ], aiTraces)
          );
        }
        return res.json(textBookingTick.response);
      }

      // Fresh-start semantics: a null cursor is only valid for 'start' (§C.15).
      const cursorId = body.cursor as string;
      if (!cursorId) {
        return res.status(400).json({ error: "cursor required for text input" });
      }

      const cursorNode = definition.nodes.find((n: any) => n?.id === cursorId);
      const cursorType = cursorNode?.data?.type || cursorNode?.data?.nodeType;
      if (!cursorNode || cursorType !== "input.text") {
        return res.status(409).json({ error: "not_awaiting_text" });
      }

      const capture = captureSandboxText(
        cursorNode,
        typeof body.input.text === "string" ? body.input.text : "",
        body.context,
        definition.edges
      );

      // Invalid-text path: no runFlow called, so trace/steps are empty. The invalid
      // re-prompt bubble IS in messages[], the panel renders it there.
      if (capture.kind === "invalid") {
        messages.push({
          nodeId: cursorId,
          nodeType: "input.text",
          type: "text",
          text: capture.invalidMessage,
        });
        return res.json({
          status: "awaiting_input",
          cursor: cursorId,
          context: body.context,
          messages,
          awaiting: { kind: "text", nodeId: cursorId },
          trace: [],
          steps: 0,
          error: null,
          aiTraces: [],
        });
      }

      const result = await runFlow({
        definition,
        startNodeId: capture.nextNodeId,
        context: capture.nextContext,
        host,
      });
      await persistAiTrace();
      return res.json(
        assembleSandboxResponse(result, definition, messages, drainBookingTrace(), aiTraces)
      );
    } catch (error: any) {
      console.error("Sandbox tick error:", error);
      return res.status(500).json({ error: error.message || "Sandbox tick failed" });
    }
  });

  // Get workflow execution logs
  app.get("/api/workflow-logs", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      // Get user's workflows
      const userWorkflows = await storage.getWorkflowsForUser(effectiveUserId);
      const workflowIds = userWorkflows.map(w => w.id);

      if (workflowIds.length === 0) {
        return res.json([]);
      }

      // Fetch execution logs for user's workflows, ordered by most recent first
      const logs = await db
        .select({
          id: workflowExecutions.id,
          workflowId: workflowExecutions.workflowId,
          workflowName: workflows.name,
          phone: workflowExecutions.phone,
          messageType: workflowExecutions.messageType,
          channel: workflowExecutions.channel,
          triggerData: workflowExecutions.triggerData,
          responsesSent: workflowExecutions.responsesSent,
          status: workflowExecutions.status,
          errorMessage: workflowExecutions.errorMessage,
          executedAt: workflowExecutions.executedAt,
        })
        .from(workflowExecutions)
        .leftJoin(workflows, eq(workflowExecutions.workflowId, workflows.id))
        .where(inArray(workflowExecutions.workflowId, workflowIds))
        .orderBy(desc(workflowExecutions.executedAt))
        .limit(100); // Limit to last 100 logs for performance

      res.json(logs);
    } catch (error: any) {
      console.error("Get workflow logs error:", error);
      res.status(500).json({ error: "Failed to fetch workflow logs" });
    }
  });

  // AI Studio — Trace Viewer: AI traces for a workflow's executions.
  // Only rows whose trigger_data carries an `aiTrace` are returned.
  app.get("/api/workflows/:id/ai-traces", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const workflowId = parseInt(req.params.id);
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "Invalid workflow id" });
      }

      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      const rows = await db
        .select({
          id: workflowExecutions.id,
          executedAt: workflowExecutions.executedAt,
          channel: workflowExecutions.channel,
          phone: workflowExecutions.phone,
          messageType: workflowExecutions.messageType,
          status: workflowExecutions.status,
          triggerData: workflowExecutions.triggerData,
        })
        .from(workflowExecutions)
        .where(eq(workflowExecutions.workflowId, workflowId))
        .orderBy(desc(workflowExecutions.executedAt))
        .limit(200);

      const traces = rows
        .map((row) => {
          const triggerData = (row.triggerData ?? {}) as Record<string, any>;
          const aiTrace = triggerData.aiTrace ?? null;
          return {
            id: row.id,
            executedAt: row.executedAt,
            channel: row.channel,
            phone: row.phone,
            messageType: row.messageType,
            status: row.status,
            aiTrace,
          };
        })
        .filter((row) => row.aiTrace !== null);

      res.json(traces);
    } catch (error: any) {
      console.error("Get AI traces error:", error);
      res.status(500).json({ error: "Failed to fetch AI traces" });
    }
  });

  // AI Studio — plan-gated. The sidebar hides the nav item for tenants without
  // `aiStudioAccess`; the endpoints below enforce the same gate server-side.
  async function ensureAiStudioAccess(req: AuthRequest, res: Response): Promise<boolean> {
    const allowed = await resolveAiStudioAccess(getEffectiveUserId(req));
    if (!allowed) {
      res.status(403).json({ error: "Your plan does not include AI Studio." });
      return false;
    }
    return true;
  }

  // AI Studio — workflow-scoped config (Instructions + Persona + Objectives),
  // stored in `settings`.
  app.get("/api/ai-studio/config", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      if (!(await ensureAiStudioAccess(req, res))) return;
      const workflowId = parseInt(String(req.query.workflowId ?? ""));
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "workflowId is required" });
      }
      const config = await loadAiStudioConfig(workflowId);
      res.json(config);
    } catch (error: any) {
      console.error("Get AI Studio config error:", error);
      res.status(500).json({ error: "Failed to fetch AI Studio config" });
    }
  });

  app.put("/api/ai-studio/config", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      if (!(await ensureAiStudioAccess(req, res))) return;
      const { workflowId, instructions, persona, objectives, leadsTab, leadsColumns } = req.body ?? {};
      const wfId = parseInt(String(workflowId ?? ""));
      if (!Number.isInteger(wfId)) {
        return res.status(400).json({ error: "workflowId is required" });
      }

      if (instructions !== undefined && typeof instructions !== "string") {
        return res.status(400).json({ error: "instructions must be a string" });
      }

      if (objectives !== undefined && !Array.isArray(objectives)) {
        return res.status(400).json({ error: "objectives must be an array of strings" });
      }

      if (leadsTab !== undefined && typeof leadsTab !== "string") {
        return res.status(400).json({ error: "leadsTab must be a string" });
      }

      if (leadsColumns !== undefined && typeof leadsColumns !== "string") {
        return res.status(400).json({ error: "leadsColumns must be a string" });
      }

      const cleanObjectives = Array.isArray(objectives)
        ? objectives
            .filter((v: unknown): v is string => typeof v === "string")
            .map((v: string) => v.trim())
            .filter((v: string) => v.length > 0)
        : undefined;

      const cleanPersona = {
        alias: typeof persona?.alias === "string" ? persona.alias.trim() : "",
        title: typeof persona?.title === "string" ? persona.title.trim() : "",
        description: typeof persona?.description === "string" ? persona.description.trim() : "",
      };

      if (instructions !== undefined) {
        await storage.setSetting(aiStudioInstructionsKey(wfId), instructions);
      }
      if (persona !== undefined) {
        await storage.setSetting(aiStudioPersonaKey(wfId), JSON.stringify(cleanPersona));
      }
      if (cleanObjectives !== undefined) {
        await storage.setSetting(aiStudioObjectivesKey(wfId), JSON.stringify(cleanObjectives));
      }
      if (leadsTab !== undefined) {
        await storage.setSetting(aiLeadsTabKey(wfId), String(leadsTab).trim());
      }
      if (leadsColumns !== undefined) {
        await storage.setSetting(aiLeadsColumnsKey(wfId), String(leadsColumns).trim());
      }

      const config = await loadAiStudioConfig(wfId);
      res.json(config);
    } catch (error: any) {
      console.error("Update AI Studio config error:", error);
      res.status(500).json({ error: "Failed to update AI Studio config" });
    }
  });

  // AI Studio — Knowledge & Scenarios: read-only views over the AI node's
  // connected Google Sheets. Reads only; no writes except the header sync below.

  // Find the first AI node and its googleSheets config in a workflow definition.
  function findAiSheetsConfig(workflow: any): { aiNodeId: string | null; googleSheets: any | null } {
    const definition = (workflow?.definitionJson ?? {}) as any;
    const nodes = Array.isArray(definition.nodes) ? definition.nodes : [];
    const aiNode = nodes.find(
      (n: any) => (n?.data?.type || n?.data?.nodeType) === "action.ai_agent"
    );
    if (!aiNode) return { aiNodeId: null, googleSheets: null };
    const config = aiNode?.data?.config ?? {};
    return { aiNodeId: aiNode?.id ?? null, googleSheets: config.googleSheets ?? null };
  }

  app.get("/api/ai-studio/sheets", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      if (!(await ensureAiStudioAccess(req, res))) return;
      const workflowId = parseInt(String(req.query.workflowId ?? ""));
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "workflowId is required" });
      }
      const effectiveUserId = getEffectiveUserId(req);
      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }
      const { aiNodeId, googleSheets } = findAiSheetsConfig(workflow);
      res.json({ workflowId, aiNodeId, googleSheets });
    } catch (error: any) {
      console.error("Get AI Studio sheets error:", error);
      res.status(500).json({ error: "Failed to fetch AI Studio sheets" });
    }
  });

  app.get("/api/ai-studio/sheets/:tab/rows", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      if (!(await ensureAiStudioAccess(req, res))) return;
      const workflowId = parseInt(String(req.query.workflowId ?? ""));
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "workflowId is required" });
      }
      const tab = String(req.params.tab ?? "").trim();
      if (!tab) {
        return res.status(400).json({ error: "tab is required" });
      }

      const effectiveUserId = getEffectiveUserId(req);
      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }
      const { googleSheets } = findAiSheetsConfig(workflow);
      if (!googleSheets?.spreadsheetId) {
        return res.status(400).json({ error: "No Google Sheets connected to this workflow's AI node" });
      }

      const { lookupSheetRows } = await import("./workflows/googleSheetsExecutor");
      const result = await lookupSheetRows(googleSheets.spreadsheetId, tab, { maxRows: 200 });
      if (!result.success) {
        return res.status(400).json({ error: result.error || "Failed to read the sheet tab" });
      }
      res.json({ tab, rows: result.rows });
    } catch (error: any) {
      console.error("Get AI Studio sheet rows error:", error);
      res.status(500).json({ error: "Failed to read the sheet tab" });
    }
  });

  // AI Studio — list every tab in the connected spreadsheet.
  app.get("/api/ai-studio/sheets/:workflowId/tabs", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      if (!(await ensureAiStudioAccess(req, res))) return;
      const workflowId = parseInt(String(req.params.workflowId ?? ""));
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "workflowId is required" });
      }
      const effectiveUserId = getEffectiveUserId(req);
      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }
      const { googleSheets } = findAiSheetsConfig(workflow);
      if (!googleSheets?.spreadsheetId) {
        return res.status(400).json({ error: "No Google Sheets connected to this workflow's AI node" });
      }
      const { listSheetTabs } = await import("./workflows/googleSheetsExecutor");
      const result = await listSheetTabs(googleSheets.spreadsheetId);
      if (!result.success) {
        return res.status(400).json({ error: result.error || "Failed to list tabs" });
      }
      res.json({ tabs: result.tabs });
    } catch (error: any) {
      console.error("List AI Studio tabs error:", error);
      res.status(500).json({ error: "Failed to list tabs" });
    }
  });

  // AI Studio — the header row (columns) of a specific tab.
  app.get("/api/ai-studio/sheets/:workflowId/tabs/:tabName/columns", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      if (!(await ensureAiStudioAccess(req, res))) return;
      const workflowId = parseInt(String(req.params.workflowId ?? ""));
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "workflowId is required" });
      }
      const tabName = String(req.params.tabName ?? "").trim();
      if (!tabName) {
        return res.status(400).json({ error: "tabName is required" });
      }
      const effectiveUserId = getEffectiveUserId(req);
      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }
      const { googleSheets } = findAiSheetsConfig(workflow);
      if (!googleSheets?.spreadsheetId) {
        return res.status(400).json({ error: "No Google Sheets connected to this workflow's AI node" });
      }
      const { fetchSheetHeaders } = await import("./workflows/googleSheetsExecutor");
      const result = await fetchSheetHeaders(googleSheets.spreadsheetId, tabName);
      if (!result.success) {
        return res.status(400).json({ error: result.error || "Failed to read the tab columns" });
      }
      res.json({ tab: tabName, columns: result.headers });
    } catch (error: any) {
      console.error("Get AI Studio tab columns error:", error);
      res.status(500).json({ error: "Failed to read the tab columns" });
    }
  });

  app.post("/api/ai-studio/sheets/sync", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      if (!(await ensureAiStudioAccess(req, res))) return;
      const workflowId = parseInt(String(req.body?.workflowId ?? req.query.workflowId ?? ""));
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "workflowId is required" });
      }
      const effectiveUserId = getEffectiveUserId(req);
      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      const definition = (workflow.definitionJson ?? {}) as any;
      const nodes = Array.isArray(definition.nodes) ? definition.nodes : [];
      const aiIndex = nodes.findIndex(
        (n: any) => (n?.data?.type || n?.data?.nodeType) === "action.ai_agent"
      );
      if (aiIndex === -1) {
        return res.status(400).json({ error: "This workflow has no AI Agent node" });
      }

      const config = nodes[aiIndex]?.data?.config ?? {};
      const googleSheets = config.googleSheets ?? {};
      if (!googleSheets?.spreadsheetId) {
        return res.status(400).json({ error: "No Google Sheets connected to this workflow's AI node" });
      }

      const tabs: string[] = Array.isArray(googleSheets.tabs) && googleSheets.tabs.length > 0
        ? googleSheets.tabs
        : ["Intents", "Workflow_Steps"];

      const { fetchSheetHeaders } = await import("./workflows/googleSheetsExecutor");
      const detected: Record<string, string[]> = { ...(googleSheets.detected ?? {}) };
      const results: Record<string, { headers: string[]; rowCount: number; error?: string }> = {};

      for (const tab of tabs) {
        const res = await fetchSheetHeaders(googleSheets.spreadsheetId, tab);
        results[tab] = { headers: res.headers, rowCount: res.rowCount, ...(res.error ? { error: res.error } : {}) };
        if (res.success) detected[tab] = res.headers;
      }

      // Persist the refreshed `detected` headers back into the workflow definition.
      nodes[aiIndex] = {
        ...nodes[aiIndex],
        data: {
          ...(nodes[aiIndex]?.data ?? {}),
          config: {
            ...config,
            googleSheets: { ...googleSheets, detected },
          },
        },
      };
      await storage.updateWorkflow(workflowId, { definitionJson: { ...definition, nodes } });

      res.json({ detected, results });
    } catch (error: any) {
      console.error("Sync AI Studio sheet headers error:", error);
      res.status(500).json({ error: "Failed to sync sheet headers" });
    }
  });

  // AI Studio — Scenario Builder: overwrite the Workflow_Steps tab with edited steps.
  app.post("/api/ai-studio/scenarios/:workflowId/steps", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      if (!(await ensureAiStudioAccess(req, res))) return;
      const workflowId = parseInt(String(req.params.workflowId ?? ""));
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "workflowId is required" });
      }
      const effectiveUserId = getEffectiveUserId(req);
      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      const { googleSheets } = findAiSheetsConfig(workflow);
      if (!googleSheets?.spreadsheetId) {
        return res.status(400).json({ error: "No Google Sheets connected to this workflow's AI node" });
      }

      const steps = Array.isArray(req.body?.steps) ? req.body.steps : null;
      if (!steps) {
        return res.status(400).json({ error: "steps must be an array" });
      }
      const intentId = String(req.body?.intent_id ?? "").trim();
      if (!intentId) {
        return res.status(400).json({ error: "intent_id is required" });
      }

      const tabs: string[] = Array.isArray(googleSheets.tabs) && googleSheets.tabs.length > 0
        ? googleSheets.tabs
        : ["Intents", "Workflow_Steps"];
      const stepsTab = tabs.find((t) => /step/i.test(t)) ?? "Workflow_Steps";

      const schema = AI_SHEET_TAB_SCHEMA.find((t) => t.tab === "Workflow_Steps");
      if (!schema) {
        return res.status(500).json({ error: "Workflow_Steps schema missing" });
      }

      // Resolve the actual header for a canonical key (owner override → canonical).
      const headerFor = (key: string): string => {
        const override = googleSheets.columns?.[stepsTab]?.[key];
        if (typeof override === "string" && override.trim()) return override.trim();
        const col = schema.columns.find((c) => c.key === key);
        return col?.column ?? key;
      };

      const { readSheetRawValues, overwriteSheetTab } = await import("./workflows/googleSheetsExecutor");

      // Read existing rows so we can replace only this intent's rows (preserving others).
      const raw = await readSheetRawValues(googleSheets.spreadsheetId, stepsTab);
      const headerRow: string[] = raw.success && raw.values.length > 0
        ? raw.values[0].map((h: any) => String(h ?? "").trim())
        : schema.columns.map((c) => headerFor(c.key));
      const existingDataRows: any[][] = raw.success ? raw.values.slice(1) : [];

      // Map header name (lowercased) → canonical key, for positional row building.
      // Index every alias the sheet might use (owner override, canonical key, default column).
      const headerToKey = new Map<string, string>();
      for (const c of schema.columns) {
        headerToKey.set(headerFor(c.key).toLowerCase(), c.key);
        headerToKey.set(c.key.toLowerCase(), c.key);
        headerToKey.set(c.column.toLowerCase(), c.key);
      }

      const intentIdx = headerRow.findIndex(
        (h) => headerToKey.get(h.toLowerCase()) === "intent_id"
      );
      const remaining = intentIdx >= 0
        ? existingDataRows.filter((row) => String(row[intentIdx] ?? "").trim() !== intentId)
        : existingDataRows;

      // The owner may fill a column the sheet does not have yet (e.g. `validation`
      // added to the schema after the tab was created). The positional write below
      // is driven by the header row, so a missing header would silently drop the
      // value. Append every schema column that carries data but has no header.
      const finalHeader = [...headerRow];
      for (const c of schema.columns) {
        const header = headerFor(c.key);
        if (finalHeader.some((h) => headerToKey.get(h.toLowerCase()) === c.key)) continue;
        const used = steps.some((step: any) => {
          const v = step?.[c.key];
          return v !== undefined && v !== null && String(v).trim() !== "";
        });
        if (!used) continue;
        finalHeader.push(header);
        headerToKey.set(header.toLowerCase(), c.key);
      }

      const newRows = steps.map((step: any) =>
        finalHeader.map((h) => {
          const key = headerToKey.get(h.toLowerCase());
          if (!key) return "";
          const v = step?.[key];
          return v === undefined || v === null ? "" : String(v);
        })
      );

      const result = await overwriteSheetTab(googleSheets.spreadsheetId, stepsTab, [finalHeader, ...remaining, ...newRows]);
      if (!result.success) {
        return res.status(400).json({ error: result.error || "Failed to write the Workflow_Steps tab" });
      }

      res.json({ success: true, count: steps.length, updatedRows: result.updatedRows });
    } catch (error: any) {
      console.error("Write AI Studio steps error:", error);
      res.status(500).json({ error: "Failed to write the Workflow_Steps tab" });
    }
  });

  // AI Studio — KPI aggregations over a workflow's AI traces.
  app.get("/api/ai-studio/kpis", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      if (!(await ensureAiStudioAccess(req, res))) return;
      const workflowId = parseInt(String(req.query.workflowId ?? ""));
      if (!Number.isInteger(workflowId)) {
        return res.status(400).json({ error: "workflowId is required" });
      }
      const effectiveUserId = getEffectiveUserId(req);
      const workflow = await storage.getWorkflow(workflowId);
      if (!workflow || workflow.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Workflow not found" });
      }

      // `days` > 0 limits the window; 0 / absent / invalid means all time.
      const daysRaw = parseInt(String(req.query.days ?? "30"), 10);
      const days = Number.isInteger(daysRaw) && daysRaw > 0 ? daysRaw : 0;

      const conditions = [
        eq(workflowExecutions.workflowId, workflowId),
        // Only rows that actually ran an AI node (and therefore carry a trace).
        sql`${workflowExecutions.triggerData} ? 'aiTrace'`,
      ];
      if (days > 0) {
        conditions.push(gte(workflowExecutions.executedAt, sql`now() - ${days} * interval '1 day'`));
      }

      const rows = await db
        .select({
          phone: workflowExecutions.phone,
          executedAt: workflowExecutions.executedAt,
          triggerData: workflowExecutions.triggerData,
        })
        .from(workflowExecutions)
        .where(and(...conditions))
        .orderBy(asc(workflowExecutions.executedAt));

      const metrics = computeKpis(
        rows.map((r) => ({
          phone: r.phone,
          executedAt: r.executedAt,
          aiTrace: (r.triggerData as any)?.aiTrace ?? null,
        }))
      );

      res.json(metrics);
    } catch (error: any) {
      console.error("Get AI Studio KPIs error:", error);
      res.status(500).json({ error: "Failed to compute KPIs" });
    }
  });

  // Get all jobs for current user
  app.get("/api/jobs", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const jobs = await storage.getJobsForUser(effectiveUserId);
      res.json(jobs);
    } catch (error: any) {
      console.error("Get jobs error:", error);
      res.status(500).json({ error: "Failed to fetch jobs" });
    }
  });

  // Get job details with messages
  app.get("/api/jobs/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const jobId = parseInt(req.params.id);
      const job = await storage.getJob(jobId);

      if (!job || job.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Job not found" });
      }

      const messages = await storage.getMessagesForJob(jobId);
      // Rows written before the white-label guard can still hold raw upstream
      // billing text; sanitize on read so history never leaks it either.
      const publicMessages = messages.map((message) =>
        message.error
          ? { ...message, error: publicProviderErrorText(message.error) }
          : message
      );
      
      // Recalculate job statistics from actual message statuses
      let queued = 0, pending = 0, sent = 0, delivered = 0, read = 0, failed = 0, replied = 0;
      
      for (const message of messages) {
        switch (message.status) {
          case "QUEUED": queued++; break;
          case "PENDING": pending++; break;
          case "SENT": sent++; break;
          case "DELIVERED": delivered++; break;
          case "READ": read++; break;
          case "FAILED": failed++; break;
          case "REPLIED": replied++; break;
        }
      }
      
      // Calculate overall job status
      // CRITICAL: PAUSED status should be preserved - never overwrite PAUSED with PROCESSING
      let jobStatus: "QUEUED" | "PENDING" | "PROCESSING" | "PAUSED" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "PARTIAL" = "QUEUED";
      const total = messages.length;
      
      // IMPORTANT: If job is already PAUSED, keep it PAUSED regardless of message states
      if (job.status === "PAUSED") {
        jobStatus = "PAUSED";
      } else if (queued > 0 || pending > 0) {
        // If there are still QUEUED or PENDING messages and job is not paused, it's running
        jobStatus = "PROCESSING";
      } else if (failed === total) {
        jobStatus = "FAILED";
      } else if (failed > 0 && (delivered + read + replied + failed) === total) {
        jobStatus = "PARTIAL";
      } else if (read === total || replied > 0) {
        jobStatus = "READ";
      } else if (delivered === total) {
        jobStatus = "DELIVERED";
      } else if (sent > 0 || delivered > 0 || read > 0) {
        jobStatus = "SENT";
      }
      
      // Update job statistics if they differ from database (but only update counts, not status if PAUSED)
      const statsChanged = job.queued !== queued || job.pending !== pending || job.sent !== sent || 
          job.delivered !== delivered || job.read !== read || job.failed !== failed || 
          job.replied !== replied;
      const statusChanged = job.status !== jobStatus && job.status !== "PAUSED";
      
      if (statsChanged || statusChanged) {
        const updateData: any = {
          queued,
          pending,
          sent,
          delivered,
          read,
          failed,
          replied,
        };
        // Only update status if job is not PAUSED
        if (job.status !== "PAUSED") {
          updateData.status = jobStatus;
        }
        await storage.updateJob(jobId, updateData);
      }
      
      console.log(`[Job ${jobId}] Recalculated statistics:`, {
        queued, pending, sent, delivered, read, failed, replied, status: jobStatus
      });

      const response = {
        ...job,
        queued,
        pending,
        sent,
        delivered,
        read,
        failed,
        replied,
        status: jobStatus,
        messages: publicMessages,
      };

      res.json(response);
    } catch (error: any) {
      console.error("Get job error:", error);
      res.status(500).json({ error: "Failed to fetch job" });
    }
  });

  // Stop (pause) a running bulk job
  app.patch("/api/jobs/:id/stop", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const jobId = parseInt(req.params.id);
      const job = await storage.getJob(jobId);

      if (!job || job.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Job not found" });
      }

      if (job.type !== "BULK") {
        return res.status(400).json({ error: "Only bulk jobs can be stopped" });
      }

      // Check if job is actually running by looking at messages, not just status field
      // This fixes race condition where status field hasn't been updated yet
      const messages = await storage.getMessagesForJob(jobId);
      const hasQueuedOrPending = messages.some(m => m.status === "QUEUED" || m.status === "PENDING");
      const isRunningStatus = job.status === "PROCESSING" || job.status === "QUEUED" || job.status === "PENDING";
      
      if (!hasQueuedOrPending && !isRunningStatus) {
        return res.status(400).json({ error: "Job is not running - all messages have been processed" });
      }

      await storage.updateJob(jobId, { status: "PAUSED" });
      
      console.log(`[Job ${jobId}] Paused by user ${effectiveUserId}`);
      
      res.json({ success: true, message: "Job paused successfully" });
    } catch (error: any) {
      console.error("Stop job error:", error);
      res.status(500).json({ error: "Failed to stop job" });
    }
  });

  // Resume a paused bulk job
  app.patch("/api/jobs/:id/resume", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const jobId = parseInt(req.params.id);
      const job = await storage.getJob(jobId);

      if (!job || job.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Job not found" });
      }

      if (job.type !== "BULK") {
        return res.status(400).json({ error: "Only bulk jobs can be resumed" });
      }

      if (job.status !== "PAUSED") {
        return res.status(400).json({ error: "Job is not paused" });
      }

      // Check for other running jobs
      const existingJobs = await storage.getJobsForUser(effectiveUserId);
      const runningJob = existingJobs.find(j => 
        j.id !== jobId &&
        j.type === "BULK" && 
        (j.status === "PROCESSING" || j.status === "QUEUED" || j.status === "PENDING")
      );
      if (runningJob) {
        return res.status(409).json({ 
          error: "You already have another running bulk campaign. Please stop it first.",
          runningJobId: runningJob.id
        });
      }

      // Get the channel for this job
      const channel = await storage.getChannel(job.channelId!);
      if (!channel || channel.status !== "ACTIVE") {
        return res.status(400).json({ error: "Channel is not available" });
      }
      const providerReady =
        channel.provider === "waia" ? !!channel.waiaConnectionId : !!channel.whapiChannelToken;
      if (!providerReady) {
        return res.status(400).json({ error: "Channel is not connected. Reconnect it and try again." });
      }

      // Update status and restart processing
      await storage.updateJob(jobId, { status: "PROCESSING" });
      
      console.log(`[Job ${jobId}] Resumed by user ${effectiveUserId}`);
      
      // Start background processing again
      processBulkJob(jobId, channel).catch(err => {
        console.error(`Bulk job ${jobId} resume processing error:`, err);
      });
      
      res.json({ success: true, message: "Job resumed successfully" });
    } catch (error: any) {
      console.error("Resume job error:", error);
      res.status(500).json({ error: "Failed to resume job" });
    }
  });

  // Delete a job (only if paused, completed, or failed)
  app.delete("/api/jobs/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const jobId = parseInt(req.params.id);
      const job = await storage.getJob(jobId);

      if (!job || job.userId !== effectiveUserId) {
        return res.status(404).json({ error: "Job not found" });
      }

      // Don't allow deleting running jobs
      if (job.status === "PROCESSING" || job.status === "PENDING") {
        return res.status(400).json({ error: "Cannot delete a running job. Please stop it first." });
      }

      // Delete the job (messages will cascade delete)
      await storage.deleteJob(jobId);
      
      console.log(`[Job ${jobId}] Deleted by user ${effectiveUserId}`);
      
      res.json({ success: true, message: "Job deleted successfully" });
    } catch (error: any) {
      console.error("Delete job error:", error);
      res.status(500).json({ error: "Failed to delete job" });
    }
  });

  // ============================================================================
  // ADMIN ENDPOINTS
  // ============================================================================

  // Get main admin balance (admin only)
  app.get("/api/admin/balance", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const balance = await storage.getMainDaysBalance();
      res.json({ balance });
    } catch (error: any) {
      console.error("Get main balance error:", error);
      res.status(500).json({ error: "Failed to fetch main balance" });
    }
  });

  // Top up main admin balance (admin only)
  app.post("/api/admin/balance/topup", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const { days, note } = req.body;

      if (!days || days < 1) {
        return res.status(400).json({ error: "Days must be at least 1" });
      }

      // Update main balance
      const newBalance = await storage.updateMainDaysBalance(days);

      // Log transaction
      await storage.createBalanceTransaction({
        type: "topup",
        days,
        channelId: null,
        userId: req.userId!,
        note: note || `Admin top-up by ${req.userId}`,
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "TOPUP_BALANCE",
        meta: {
          days,
          newBalance,
          adminId: req.userId
        },
      });

      res.json({ success: true, balance: newBalance });
    } catch (error: any) {
      console.error("Top up balance error:", error);
      res.status(500).json({ error: "Failed to top up balance" });
    }
  });

  // Get balance transactions (admin only)
  app.get("/api/admin/balance/transactions", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 100;
      const transactions = await storage.getBalanceTransactions(limit);

      // Enrich with user and channel data
      const enrichedTransactions = await Promise.all(
        transactions.map(async (tx) => {
          let user = null;
          let channel = null;

          if (tx.userId) {
            const u = await storage.getUser(tx.userId);
            user = u ? { id: u.id, name: u.name, email: u.email } : null;
          }

          if (tx.channelId) {
            const c = await storage.getChannel(tx.channelId);
            channel = c ? { id: c.id, label: c.label } : null;
          }

          return {
            ...tx,
            user,
            channel,
          };
        })
      );

      res.json(enrichedTransactions);
    } catch (error: any) {
      console.error("Get transactions error:", error);
      res.status(500).json({ error: "Failed to fetch transactions" });
    }
  });

  // Delete balance transaction (admin only)
  app.delete("/api/admin/balance/transactions/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const transactionId = parseInt(req.params.id);
      
      if (isNaN(transactionId)) {
        return res.status(400).json({ error: "Invalid transaction ID" });
      }

      // Get the transaction before deleting to reverse its effect
      const transaction = await storage.getBalanceTransaction(transactionId);
      
      if (!transaction) {
        return res.status(404).json({ error: "Transaction not found" });
      }

      // Calculate the reverse adjustment
      // TOPUP and REFUND added days to balance, so we subtract when deleting
      // ALLOCATE and ADJUSTMENT removed days from balance, so we add back when deleting
      let balanceAdjustment = 0;
      if (transaction.type === "topup" || transaction.type === "refund") {
        balanceAdjustment = -transaction.days; // Subtract the added days
      } else if (transaction.type === "allocate" || transaction.type === "adjustment") {
        balanceAdjustment = transaction.days; // Add back the removed days
      }

      // Check if adjustment would result in negative balance
      const currentBalance = await storage.getMainDaysBalance();
      if (currentBalance + balanceAdjustment < 0) {
        return res.status(400).json({ 
          error: `Cannot delete transaction: would result in negative balance (${currentBalance + balanceAdjustment})` 
        });
      }

      // Delete the transaction
      await storage.deleteBalanceTransaction(transactionId);

      // Adjust the main balance if needed
      if (balanceAdjustment !== 0) {
        await storage.updateMainDaysBalance(balanceAdjustment);
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "DELETE_TRANSACTION",
        meta: {
          transactionId,
          transactionType: transaction.type,
          days: transaction.days,
          balanceAdjustment,
          adminId: req.userId
        },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete transaction error:", error);
      res.status(500).json({ error: "Failed to delete transaction" });
    }
  });

  // Adjust main admin balance (admin only) - supports both add and remove
  app.post("/api/admin/balance/adjust", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const { days, note } = req.body;

      if (!days || days === 0) {
        return res.status(400).json({ error: "Days must be non-zero" });
      }

      // Get current balance to check if removal is valid
      const currentBalance = await storage.getMainDaysBalance();
      const newBalance = currentBalance + days;

      if (newBalance < 0) {
        return res.status(400).json({ error: "Insufficient balance to remove days" });
      }

      // Update main balance
      const updatedBalance = await storage.updateMainDaysBalance(days);

      // Log transaction with appropriate type
      const transactionType = days > 0 ? "topup" : "adjustment";
      await storage.createBalanceTransaction({
        type: transactionType,
        days: Math.abs(days),
        channelId: null,
        userId: req.userId!,
        note: note || `Admin ${days > 0 ? 'added' : 'removed'} ${Math.abs(days)} days`,
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: days > 0 ? "ADD_BALANCE" : "REMOVE_BALANCE",
        meta: {
          days,
          newBalance: updatedBalance,
          adminId: req.userId
        },
      });

      res.json({ success: true, balance: updatedBalance });
    } catch (error: any) {
      console.error("Adjust balance error:", error);
      res.status(500).json({ error: "Failed to adjust balance" });
    }
  });

  // Get all users (admin only)
  app.get("/api/admin/users", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const users = await storage.getAllUsers();

      // Base matrix for accounts without a subscription, read once.
      const defaultPageAccessSetting = await storage.getSetting("default_page_access");
      let defaultPageAccess: unknown = {};
      if (defaultPageAccessSetting?.value) {
        try {
          defaultPageAccess = JSON.parse(defaultPageAccessSetting.value);
        } catch {
          defaultPageAccess = {};
        }
      }

      // Enrich with subscription and channel data
      const userById = new Map(users.map((u) => [u.id, u]));
      const enrichedUsers = await Promise.all(
        users.map(async (user) => {
          const subscription = await storage.getActiveSubscriptionForUser(user.id);
          let currentPlan = null;
          if (subscription) {
            currentPlan = await storage.getPlan(subscription.planId);
          }
          const channels = await storage.getChannelsForUser(user.id);

          // Calculate total days remaining across all channels
          let totalChannelDays = 0;
          for (const channel of channels) {
            const daysRemaining = await storage.calculateChannelDaysRemaining(channel.id);
            totalChannelDays += daysRemaining;
          }

          // Calculate user status - only derive expired/active, respect manual status overrides.
          // Agents inherit their owner's plan and have no channels of their own,
          // so "expired" is meaningless for them: surface them as active (or their
          // manual suspended/banned state) instead of a misleading "expired".
          const isAgent = user.parentUserId != null;
          let calculatedStatus = user.status;
          if (isAgent) {
            if (calculatedStatus === "expired") calculatedStatus = "active";
          } else if (user.status === "active" || user.status === "expired") {
            // Only override active/expired status based on channels
            const hasActiveChannels = channels.some(c => c.status === "ACTIVE");
            calculatedStatus = hasActiveChannels ? "active" : "expired";
          }
          // Preserve banned, disabled, pending, and other manual statuses as-is

          // An agent's own status can't see its owner's suspension: the agent
          // still reads "active" even though it cannot log in. Surface that here.
          const suspendedByOwner =
            isAgent &&
            accountBlockReason(user, userById.get(user.parentUserId!) ?? null) === "owner";

          // Suspended users belong in the Suspended Users tab, not the main list.
          // Same for an agent whose owner is suspended: the account is gone, so
          // the agent must not show up here indented under a missing owner.
          if (calculatedStatus === "suspended" || suspendedByOwner) return null;

          const { passwordHash: _, ...userWithoutPassword } = user;
          // What the drawer should paint as the starting matrix. Admins see
          // every page until they are given explicit overrides, so an empty
          // matrix would be a lie that the next save would then enforce.
          const { effectivePageAccess, hasOverrides } = computePageAccess({
            plan: currentPlan ?? null,
            subscription,
            user,
            fallback: defaultPageAccess,
          });
          const drawerPageAccess =
            user.role === "admin" && !hasOverrides ? allPagesAllowed() : effectivePageAccess;

          return {
            ...userWithoutPassword,
            daysBalance: totalChannelDays, // Override deprecated field with calculated channel days
            status: calculatedStatus, // Override active/expired based on channels, preserve manual overrides
            suspendedByOwner,
            currentPlan,
            activeSubscription: subscription, // Include subscription for page access overrides
            effectivePageAccess: drawerPageAccess,
            hasPageAccessOverrides: hasOverrides,
            channelsUsed: channels.length,
            channelsLimit: currentPlan?.channelsLimit || 0,
          };
        })
      );

      // Drop nulls produced by the suspended-user filter above.
      const enrichedUsersNonNull = enrichedUsers.filter(Boolean);

      res.json(enrichedUsersNonNull);
    } catch (error: any) {
      console.error("Get users error:", error);
      res.status(500).json({ error: "Failed to fetch users" });
    }
  });

  // Add days to user balance (admin only) - NOTE: This is for user balance pool only, NOT channel activation
  // For channel activation with WHAPI integration, use /api/admin/users/:userId/channels/:channelId/activate
  app.post("/api/admin/users/:id/add-days", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);
      const { days } = req.body;

      if (!days || days <= 0) {
        return res.status(400).json({ error: "Invalid days value" });
      }

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const updated = await storage.updateUser(userId, {
        daysBalance: (user.daysBalance || 0) + days,
        status: "active",
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "ADD_DAYS",
        meta: {
          entity: "user",
          entityId: userId,
          days,
          adminId: req.userId
        },
      });

      res.json(updated);
    } catch (error: any) {
      console.error("Add days error:", error);
      res.status(500).json({ error: "Failed to add days" });
    }
  });

  // Remove days from user balance (admin only) - NOTE: This is for user balance pool only
  app.post("/api/admin/users/:id/remove-days", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);
      const { days } = req.body;

      if (!days || days <= 0) {
        return res.status(400).json({ error: "Invalid days value" });
      }

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const newBalance = Math.max(0, (user.daysBalance || 0) - days);
      const updated = await storage.updateUser(userId, {
        daysBalance: newBalance,
        status: newBalance <= 0 ? "expired" : user.status,
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "REMOVE_DAYS",
        meta: {
          entity: "user",
          entityId: userId,
          days,
          adminId: req.userId
        },
      });

      res.json(updated);
    } catch (error: any) {
      console.error("Remove days error:", error);
      res.status(500).json({ error: "Failed to remove days" });
    }
  });

  // Get user channels (admin only)
  app.get("/api/admin/users/:userId/channels", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.userId);
      const channels = await storage.getChannelsForUser(userId);
      res.json(channels);
    } catch (error: any) {
      console.error("Get user channels error:", error);
      res.status(500).json({ error: "Failed to fetch channels" });
    }
  });

  // Add days to channel (admin only) - activates/extends channel with days from main admin balance
  app.post("/api/admin/users/:userId/channels/:channelId/activate", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.userId);
      const channelId = parseInt(req.params.channelId);
      const { days } = req.body;

      if (!days || days < 1) {
        return res.status(400).json({ error: "Days must be at least 1" });
      }

      // Check main admin balance
      const mainBalance = await storage.getMainDaysBalance();
      if (mainBalance < days) {
        return res.status(400).json({ 
          error: "Insufficient main balance", 
          details: `Main balance has ${mainBalance} days available. Top up in Admin → Balances.` 
        });
      }

      // Get channel and verify ownership
      const channel = await storage.getChannel(channelId);
      if (!channel || channel.userId !== userId) {
        return res.status(404).json({ error: "Channel not found" });
      }

      // Get user for audit log
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // Deduct from main balance first
      const newMainBalance = await storage.updateMainDaysBalance(-days);

      // Create balance transaction
      const balanceTransaction = await storage.createBalanceTransaction({
        type: "allocate",
        days,
        channelId,
        userId,
        note: `Admin allocated ${days} days to ${user.email}'s channel`,
      });

      // Call WHAPI API - create for PENDING channels, extend for existing ones.
      // Coexistence (WAIA) channels have no WHAPI identity: skip the provider
      // call entirely and just activate the channel locally below.
      let whapiResponse = null;
      if (channel.provider !== "waia") {
        try {
          if (!channel.whapiChannelId && channel.status === "PENDING") {
            // PENDING channel - create new WHAPI channel
            console.log("Creating new WHAPI channel for", channel.label);
            whapiResponse = await whapi.createWhapiChannel(channel.label, channel.phone);
            
            // Store WHAPI metadata
            await storage.updateChannel(channelId, {
              whapiChannelId: whapiResponse.id,
              whapiChannelToken: whapiResponse.token,
              phone: whapiResponse.phone || channel.phone,
              whapiStatus: whapiResponse.status,
              stopped: whapiResponse.stopped || false,
              creationTS: whapiResponse.creationTS ? new Date(whapiResponse.creationTS) : null,
              activeTill: whapiResponse.activeTill ? new Date(whapiResponse.activeTill) : null,
            });
          } else if (channel.whapiChannelId) {
            // Existing channel - extend days
            console.log("Extending WHAPI channel", channel.whapiChannelId);
            whapiResponse = await whapi.extendWhapiChannel(channel.whapiChannelId, days, `Admin add days for ${user.email}`);
          }
        } catch (whapiError: any) {
          console.error("WHAPI API failed:", whapiError.message);
          
          // Rollback: refund to main balance and delete the balance transaction
          await storage.updateMainDaysBalance(days);
          await storage.deleteBalanceTransaction(balanceTransaction.id);
          
          // Check if Partner account has insufficient days (402 error)
          if (whapiError.message && whapiError.message.includes("402")) {
            return res.status(503).json({ 
              error: "Insufficient channel days available", 
              details: "The system needs to be topped up with days to activate channels. Please contact the administrator."
            });
          }
          
          return res.status(500).json({ 
            error: "Failed to create/extend channel", 
            details: whapiError.message 
          });
        }
      }

      // Add days to channel (this automatically activates/extends the channel)
      const { updatedChannel } = await storage.addDaysToChannel({
        channelId,
        days,
        source: "ADMIN_MANUAL",
        balanceTransactionId: balanceTransaction.id,
        metadata: {
          adminId: req.userId,
          targetUserEmail: user.email,
        },
      });

      // Update WHAPI status if we got a response
      if (whapiResponse) {
        await storage.updateChannel(channelId, {
          whapiStatus: whapiResponse.status,
          activeTill: whapiResponse.activeTill ? new Date(whapiResponse.activeTill) : null,
        });
      }

      // Update user status to "active" if they have any active channels
      const userChannels = await storage.getChannelsForUser(userId);
      const hasActiveChannels = userChannels.some(c => c.status === "ACTIVE");
      if (hasActiveChannels && user.status === "expired") {
        await storage.updateUser(userId, { status: "active" });
        console.log(`Updated user ${user.email} status from expired to active`);
      }

      // Create audit log
      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "ADD_DAYS_TO_CHANNEL",
        meta: {
          entity: "channel",
          entityId: channelId,
          targetUserId: userId,
          days,
          adminId: req.userId,
          mainBalanceBefore: mainBalance,
          mainBalanceAfter: newMainBalance,
          channelStatus: updatedChannel.status,
          userStatusUpdated: hasActiveChannels && user.status === "expired",
        },
      });

      res.json({ 
        success: true, 
        channel: await storage.getChannel(channelId), 
        mainBalance: newMainBalance 
      });
    } catch (error: any) {
      console.error("Add days to channel error:", error);
      res.status(500).json({ error: "Failed to add days to channel" });
    }
  });

  // Ban user (admin only)
  app.post("/api/admin/users/:id/ban", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);
      const { reason } = req.body;

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      if (user.role === "admin") {
        return res.status(403).json({ error: "Cannot ban admin users" });
      }

      const updated = await storage.updateUser(userId, { status: "banned" });

      // Same rule as suspension: a banned owner cannot keep an agent logged in.
      await revokeAccountSessions(userId);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "user",
        targetId: userId,
        action: "BAN_USER",
        reason: reason || null,
        meta: { email: user.email, adminId: req.userId },
      });

      res.json(updated);
    } catch (error: any) {
      console.error("Ban user error:", error);
      res.status(500).json({ error: "Failed to ban user" });
    }
  });

  // Unban user (admin only)
  app.post("/api/admin/users/:id/unban", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // Determine new status based on active subscription
      const subscription = await storage.getActiveSubscriptionForUser(userId);
      const newStatus = subscription ? "active" : "expired";
      const updated = await storage.updateUser(userId, { status: newStatus });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "user",
        targetId: userId,
        action: "UNBAN_USER",
        meta: { email: user.email, newStatus, hasActiveSubscription: !!subscription, adminId: req.userId },
      });

      res.json(updated);
    } catch (error: any) {
      console.error("Unban user error:", error);
      res.status(500).json({ error: "Failed to unban user" });
    }
  });

  // Suspend user (admin only) — sets status='suspended'. Suspended users are
  // excluded from the main users list and shown in the Suspended Users tab.
  app.post("/api/admin/users/:id/suspend", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      if (user.role === "admin") {
        return res.status(403).json({ error: "Cannot suspend admin users" });
      }

      const updated = await storage.updateUser(userId, { status: "suspended" });

      // Take every session on the account down, agents included. The middleware
      // already refuses a suspended owner's agents; the bump additionally makes
      // the tokens they already hold unusable.
      const revokedSessions = await revokeAccountSessions(userId);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "user",
        targetId: userId,
        action: "SUSPEND_USER",
        meta: { email: user.email, adminId: req.userId, revokedSessions },
      });

      res.json(updated);
    } catch (error: any) {
      console.error("Suspend user error:", error);
      res.status(500).json({ error: "Failed to suspend user" });
    }
  });

  // Restore a suspended user (admin only) — sets status='active'.
  app.post("/api/admin/users/:id/restore", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const updated = await storage.updateUser(userId, { status: "active" });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "user",
        targetId: userId,
        action: "RESTORE_USER",
        meta: { email: user.email, adminId: req.userId },
      });

      res.json(updated);
    } catch (error: any) {
      console.error("Restore user error:", error);
      res.status(500).json({ error: "Failed to restore user" });
    }
  });

  // Reset a user's password (admin only). The admin supplies a new password; the
  // hash is replaced and every session on the account is revoked so the user is
  // forced to log in again. The current password is never read or returned.
  app.post("/api/admin/users/:id/reset-password", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);
      const password = typeof req.body?.password === "string" ? req.body.password : "";

      if (password.length < 6) {
        return res.status(400).json({ error: "Password must be at least 6 characters" });
      }

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const passwordHash = await hashPassword(password);
      await storage.updateUser(userId, { passwordHash });

      // Invalidate the account's sessions (the user and any agents under it).
      const revokedSessions = await revokeAccountSessions(userId);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "user",
        targetId: userId,
        action: "RESET_PASSWORD",
        meta: { email: user.email, adminId: req.userId, revokedSessions },
      });

      res.json({ success: true, revokedSessions });
    } catch (error: any) {
      console.error("Reset password error:", error);
      res.status(500).json({ error: "Failed to reset password" });
    }
  });

  // List suspended users (admin only). Mirrors /api/admin/users enrichment but
  // returns users with status='suspended' AND agents whose owner is suspended,
  // so a suspended tenant is fully represented in this tab (owner + its agents).
  app.get("/api/admin/users/suspended", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const users = await storage.getAllUsers();
      const ownerById = new Map(users.map((u) => [u.id, u]));

      const suspendedUsers = [];
      for (const user of users) {
        const isAgent = user.parentUserId != null;
        const suspendedByOwner =
          isAgent && accountBlockReason(user, ownerById.get(user.parentUserId!) ?? null) === "owner";
        const directlySuspended = user.status === "suspended";
        if (!directlySuspended && !suspendedByOwner) continue;

        const subscription = await storage.getActiveSubscriptionForUser(user.id);
        let currentPlan = null;
        if (subscription) {
          currentPlan = await storage.getPlan(subscription.planId);
        }
        const channels = await storage.getChannelsForUser(user.id);

        let totalChannelDays = 0;
        for (const channel of channels) {
          const daysRemaining = await storage.calculateChannelDaysRemaining(channel.id);
          totalChannelDays += daysRemaining;
        }

        const { passwordHash: _, ...userWithoutPassword } = user;
        suspendedUsers.push({
          ...userWithoutPassword,
          // Agents keep their real status ("active") and are flagged instead.
          status: directlySuspended ? "suspended" : user.status,
          suspendedByOwner,
          daysBalance: totalChannelDays,
          currentPlan,
          activeSubscription: subscription,
          channelsUsed: channels.length,
          channelsLimit: currentPlan?.channelsLimit || 0,
        });
      }

      // Owners first, then their agents, so the tab reads as nested.
      suspendedUsers.sort((a, b) => {
        const aOwner = a.suspendedByOwner ? 1 : 0;
        const bOwner = b.suspendedByOwner ? 1 : 0;
        return aOwner - bOwner || a.id - b.id;
      });

      res.json(suspendedUsers);
    } catch (error: any) {
      console.error("Get suspended users error:", error);
      res.status(500).json({ error: "Failed to fetch suspended users" });
    }
  });

  // Impersonate user (admin only)
  app.post("/api/admin/impersonate/:userId", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const targetUserId = parseInt(req.params.userId);
      
      // Prevent impersonating yourself
      if (targetUserId === req.userId) {
        return res.status(400).json({ error: "You cannot impersonate yourself" });
      }

      // Get target user
      const targetUser = await storage.getUser(targetUserId);
      if (!targetUser) {
        return res.status(404).json({ error: "User not found" });
      }

      // Don't allow impersonating other admins
      if (targetUser.role === "admin") {
        return res.status(403).json({ error: "Cannot impersonate other administrators" });
      }

      // Create audit log
      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "user",
        targetId: targetUserId,
        action: "IMPERSONATE_USER",
        meta: { 
          targetUserEmail: targetUser.email,
          targetUserName: targetUser.name,
          adminId: req.userId 
        },
      });

      // Generate new token with impersonation
      const token = generateToken(req.userId!, {
        impersonatedUserId: targetUserId,
        sessionVersion: req.user?.sessionVersion ?? 0,
      });
      
      res.cookie("token", token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
      });

      res.json({ 
        success: true, 
        impersonatedUser: {
          id: targetUser.id,
          name: targetUser.name,
          email: targetUser.email,
        }
      });
    } catch (error: any) {
      console.error("Impersonate user error:", error);
      res.status(500).json({ error: "Failed to impersonate user" });
    }
  });

  // Exit impersonation (return to admin account)
  app.post("/api/admin/exit-impersonation", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      // Only works if currently impersonating
      if (!req.isImpersonating || !req.impersonatedUser) {
        return res.status(400).json({ error: "Not currently impersonating" });
      }

      // Create audit log
      await storage.createAuditLog({
        actorUserId: req.userId!, // req.userId is the admin ID during impersonation
        targetType: "user",
        targetId: req.impersonatedUser.id, // The user that was being impersonated
        action: "EXIT_IMPERSONATION",
        meta: { adminId: req.userId },
      });

      // Generate new token without impersonation (just admin)
      const token = generateToken(req.userId!, { sessionVersion: req.user?.sessionVersion ?? 0 });
      
      res.cookie("token", token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Exit impersonation error:", error);
      res.status(500).json({ error: "Failed to exit impersonation" });
    }
  });

  // Set a user's badge color (admin only). Accepts "#rrggbb" or null.
  app.patch("/api/admin/users/:id/color", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const raw = req.body?.color;
      let color: string | null = null;
      if (raw !== null && raw !== undefined && raw !== "") {
        const value = String(raw).trim();
        if (!/^#[0-9a-fA-F]{6}$/.test(value)) {
          return res.status(400).json({ error: "Color must be a #rrggbb hex value" });
        }
        color = value.toLowerCase();
      }

      const updated = await storage.updateUser(userId, { color });
      res.json({ success: true, color: updated?.color ?? null });
    } catch (error: any) {
      console.error("Set user color error:", error);
      res.status(500).json({ error: "Failed to set user color" });
    }
  });

  // Update user subscription overrides (admin only)
  app.patch("/api/admin/users/:id/overrides", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);
      const { 
        dailyMessagesLimit, bulkMessagesLimit, channelsLimit, chatbotsLimit, 
        phonebookLimit, captureSequenceLimit, pageAccess,
        autoExtendEnabled, skipFriday, skipSaturday,
        labelManagementAllowed, contactExportAllowed, safetyMeterAllowed, customFieldsLimit, features
      } = req.body;

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // Page access is a user-level override: accounts without an active
      // subscription (admins included) must still be able to save it. A legacy
      // copy is mirrored onto the subscription when one exists so older readers
      // keep agreeing.
      const hasPageAccessOverride = pageAccess !== undefined;
      let normalizedPageAccess: Record<string, boolean> | null | undefined;
      if (hasPageAccessOverride) {
        if (pageAccess !== null && (typeof pageAccess !== "object" || Array.isArray(pageAccess))) {
          return res.status(400).json({ error: "pageAccess must be an object of booleans or null" });
        }
        normalizedPageAccess = pageAccess === null ? null : sanitizePageAccessOverrides(pageAccess);
      }

      // Split overrides into subscription-backed vs user-table flags. A user with
      // no active subscription can still receive user-level overrides (e.g.
      // pageAccess, customFieldsLimit, labelManagementAllowed), but
      // subscription-based limits require an active subscription to write into.
      const hasSubscriptionOverrides = [dailyMessagesLimit, bulkMessagesLimit, channelsLimit, chatbotsLimit, phonebookLimit, captureSequenceLimit, autoExtendEnabled, skipFriday, skipSaturday].some((v) => v !== undefined);
      const hasUserOverrides = [customFieldsLimit, labelManagementAllowed, contactExportAllowed, safetyMeterAllowed, features].some((v) => v !== undefined) || hasPageAccessOverride;

      // Get active subscription (only required when subscription-backed overrides are present)
      const subscription = await storage.getActiveSubscriptionForUser(userId);
      if (hasSubscriptionOverrides && !subscription) {
        return res.status(404).json({ error: "No active subscription found" });
      }

      // Build overrides object for subscription
      const overrides: any = {};
      if (dailyMessagesLimit !== undefined) overrides.dailyMessagesLimit = dailyMessagesLimit;
      if (bulkMessagesLimit !== undefined) overrides.bulkMessagesLimit = bulkMessagesLimit;
      if (channelsLimit !== undefined) overrides.channelsLimit = channelsLimit;
      if (chatbotsLimit !== undefined) overrides.chatbotsLimit = chatbotsLimit;
      if (phonebookLimit !== undefined) overrides.phonebookLimit = phonebookLimit;
      if (captureSequenceLimit !== undefined) overrides.captureSequenceLimit = captureSequenceLimit;
      if (hasPageAccessOverride) overrides.pageAccess = normalizedPageAccess;
      if (autoExtendEnabled !== undefined) overrides.autoExtendEnabled = autoExtendEnabled;
      if (skipFriday !== undefined) overrides.skipFriday = skipFriday;
      if (skipSaturday !== undefined) overrides.skipSaturday = skipSaturday;

      console.log(`[/api/admin/users/:id/overrides] Saving pageAccess for user ${userId}:`, JSON.stringify(normalizedPageAccess));

      // Update subscription with overrides (only when subscription-backed overrides present)
      if (subscription && Object.keys(overrides).length > 0) {
        await storage.updateSubscription(subscription.id, overrides);
      }
      
      // Update user-level settings (pageAccess + customFieldsLimit + boolean flags)
      const userUpdates: any = {};
      if (hasPageAccessOverride) {
        userUpdates.pageAccessOverrides = normalizedPageAccess;
      }
      if (customFieldsLimit !== undefined) {
        if (customFieldsLimit === null || customFieldsLimit === "") {
          userUpdates.customFieldsLimit = null;
        } else {
          const v = Number(customFieldsLimit);
          if (!Number.isInteger(v) || v < 1 || v > CUSTOM_FIELDS_MAX_LIMIT) {
            return res.status(400).json({ error: `customFieldsLimit must be between 1 and ${CUSTOM_FIELDS_MAX_LIMIT}` });
          }
          userUpdates.customFieldsLimit = v;
        }
      }
      if (labelManagementAllowed !== undefined) {
        userUpdates.labelManagementAllowed = labelManagementAllowed;
      }
      if (contactExportAllowed !== undefined) {
        userUpdates.contactExportAllowed = contactExportAllowed;
      }
      if (safetyMeterAllowed !== undefined) {
        userUpdates.safetyMeterAllowed = safetyMeterAllowed;
      }
      if (features !== undefined) {
        userUpdates.features = features; // null = inherit plan, or { coexistence: bool }
      }
      if (Object.keys(userUpdates).length > 0) {
        await storage.updateUser(userId, userUpdates);
        console.log(`[/api/admin/users/:id/overrides] Updated user settings for user ${userId}:`, JSON.stringify(userUpdates));
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: subscription ? "subscription" : "user",
        targetId: subscription ? subscription.id : userId,
        action: "UPDATE_OVERRIDES",
        meta: { userId, email: user.email, overrides, hasSubscriptionOverrides, hasUserOverrides, adminId: req.userId },
      });

      res.json({ success: true, subscription: subscription ? await storage.getActiveSubscriptionForUser(userId) : null });
    } catch (error: any) {
      console.error("Update overrides error:", error);
      res.status(500).json({ error: "Failed to update overrides" });
    }
  });

  // Delete channel via WHAPI (admin only)
  app.delete("/api/admin/channels/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const channelId = parseInt(req.params.id);

      const channel = await storage.getChannel(channelId);
      if (!channel) {
        return res.status(404).json({ error: "Channel not found" });
      }

      const user = await storage.getUser(channel.userId);

      // Step 1: Try to delete from WHAPI
      let whapiDeleteSuccess = false;
      let whapiError = null;
      
      if (channel.whapiChannelId) {
        try {
          await whapi.deleteWhapiChannel(channel.whapiChannelId);
          whapiDeleteSuccess = true;
        } catch (error: any) {
          whapiError = error.message;
          // 404 means already deleted, treat as success
          if (error.message?.includes("404") || error.message?.includes("not found")) {
            whapiDeleteSuccess = true;
          } else {
            // Network/auth errors - do not proceed with local deletion
            return res.status(500).json({ 
              error: "Failed to delete channel from provider",
              details: whapiError
            });
          }
        }
      } else {
        // No WHAPI channel ID, just delete locally
        whapiDeleteSuccess = true;
      }

      // Step 2: Calculate days to return
      const daysToReturn = channel.daysRemaining || 0;

      // Step 3: Return days to admin balance
      if (daysToReturn > 0) {
        await storage.updateMainDaysBalance(daysToReturn);
        
        await storage.createBalanceTransaction({
          type: "refund",
          days: daysToReturn,
          channelId: channel.id,
          userId: channel.userId,
          note: `Channel deleted by admin - ${daysToReturn} days returned to main balance`,
        });
      }

      // Step 4: Delete channel locally
      await storage.deleteChannel(channelId);

      // Step 5: Audit log
      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "channel",
        targetId: channelId,
        action: "DELETE_CHANNEL",
        meta: {
          channelLabel: channel.label,
          userId: channel.userId,
          userEmail: user?.email,
          daysReturned: daysToReturn,
          whapiChannelId: channel.whapiChannelId,
          whapiDeleteSuccess,
          whapiError,
          adminId: req.userId,
        },
      });

      res.json({ 
        success: true, 
        daysReturned: daysToReturn,
        mainBalance: await storage.getMainDaysBalance()
      });
    } catch (error: any) {
      console.error("Delete channel error:", error);
      res.status(500).json({ error: "Failed to delete channel" });
    }
  });

  // Get effective limits for a user (admin only)
  app.get("/api/admin/users/:id/effective-limits", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const subscription = await storage.getActiveSubscriptionForUser(userId);
      const plan = subscription ? await storage.getPlan(subscription.planId) : undefined;

      const { effectivePageAccess } = computePageAccess({
        plan: plan ?? null,
        subscription,
        user,
        fallback: {},
      });

      if (!subscription || !plan) {
        return res.json({ 
          dailyMessagesLimit: 0,
          bulkMessagesLimit: 0,
          channelsLimit: 0,
          chatbotsLimit: 0,
          pageAccess: effectivePageAccess
        });
      }

      // Merge plan limits with subscription overrides
      const effectiveLimits = {
        dailyMessagesLimit: subscription.dailyMessagesLimit ?? plan.dailyMessagesLimit,
        bulkMessagesLimit: subscription.bulkMessagesLimit ?? plan.bulkMessagesLimit,
        channelsLimit: subscription.channelsLimit ?? plan.channelsLimit,
        chatbotsLimit: subscription.chatbotsLimit ?? plan.chatbotsLimit,
        pageAccess: effectivePageAccess
      };

      res.json(effectiveLimits);
    } catch (error: any) {
      console.error("Get effective limits error:", error);
      res.status(500).json({ error: "Failed to get effective limits" });
    }
  });

  // Get workflows for a specific user (admin only)
  app.get("/api/admin/users/:id/workflows", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);
      const workflows = await storage.getWorkflowsForUser(userId);
      
      // Return only essential fields needed for webhook display
      const workflowData = workflows.map(w => ({
        id: w.id,
        name: w.name,
        webhookToken: w.webhookToken,
        isActive: w.isActive
      }));
      
      res.json(workflowData);
    } catch (error: any) {
      console.error("Get user workflows error:", error);
      res.status(500).json({ error: "Failed to fetch workflows" });
    }
  });

  // Get offline payments (admin only)
  app.get("/api/admin/offline-payments", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const payments = await storage.getOfflinePayments();

      // Enrich with user and plan data
      const enrichedPayments = await Promise.all(
        payments.map(async (payment) => {
          const user = await storage.getUser(payment.userId);
          const plan = await storage.getPlan(payment.planId);
          return {
            ...payment,
            user: user ? { id: user.id, name: user.name, email: user.email } : null,
            plan: plan ? { id: plan.id, name: plan.name } : null,
          };
        })
      );

      res.json(enrichedPayments);
    } catch (error: any) {
      console.error("Get offline payments error:", error);
      res.status(500).json({ error: "Failed to fetch payments" });
    }
  });

  // Approve offline payment (admin only)
  app.post("/api/admin/offline-payments/:id/approve", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const paymentId = parseInt(req.params.id);
      const payment = await storage.getOfflinePayment(paymentId);

      if (!payment) {
        return res.status(404).json({ error: "Payment not found" });
      }

      // Update payment status
      await storage.updateOfflinePayment(paymentId, { status: "APPROVED" });

      // Get plan
      const plan = await storage.getPlan(payment.planId);
      if (!plan) {
        return res.status(404).json({ error: "Plan not found" });
      }

      // Update user status to active
      await storage.updateUser(payment.userId, { status: "active" });

      // Get coupon if one was applied
      let couponId: number | undefined;
      if (payment.couponCode) {
        const coupon = await storage.getCouponByCode(payment.couponCode);
        if (coupon) {
          couponId = coupon.id;
          // Increment coupon usage count
          await storage.updateCoupon(coupon.id, {
            usedCount: coupon.usedCount + 1,
          });
        }
      }

      // Create subscription (coupon linked for first payment period only)
      await storage.createSubscription({
        userId: payment.userId,
        planId: payment.planId,
        couponId: couponId, // Link coupon to subscription (one-time discount)
        status: "ACTIVE",
        durationType: "MONTHLY",
        provider: "OFFLINE",
        transactionId: payment.reference,
        termsVersion: payment.termsVersion,
        agreedAt: payment.createdAt, // Use payment creation time as terms agreement time
      });

      // Get payment type for audit log
      const paymentType = (payment as any).type || "OFFLINE_PAYMENT";
      
      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "APPROVE_PAYMENT",
        meta: {
          entity: "offline_payment",
          entityId: paymentId,
          paymentType,
          adminId: req.userId
        },
      });

      res.json({ success: true, message: "Payment approved. Channel is now active. Admin can add days manually." });
    } catch (error: any) {
      console.error("Approve payment error:", error);
      res.status(500).json({ error: "Failed to approve payment" });
    }
  });

  // Reject offline payment (admin only)
  app.post("/api/admin/offline-payments/:id/reject", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const paymentId = parseInt(req.params.id);
      const payment = await storage.getOfflinePayment(paymentId);

      if (!payment) {
        return res.status(404).json({ error: "Payment not found" });
      }

      await storage.updateOfflinePayment(paymentId, { status: "REJECTED" });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "REJECT_PAYMENT",
        meta: {
          entity: "offline_payment",
          entityId: paymentId,
          adminId: req.userId
        },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Reject payment error:", error);
      res.status(500).json({ error: "Failed to reject payment" });
    }
  });

  // Delete offline payment (admin only)
  app.delete("/api/admin/offline-payments/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const paymentId = parseInt(req.params.id);
      const payment = await storage.getOfflinePayment(paymentId);

      if (!payment) {
        return res.status(404).json({ error: "Payment not found" });
      }

      // Permanently delete from database
      await storage.deleteOfflinePayment(paymentId);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "DELETE_PAYMENT",
        meta: {
          entity: "offline_payment",
          entityId: paymentId,
          adminId: req.userId,
          deletedPayment: {
            userId: payment.userId,
            planId: payment.planId,
            amount: payment.amount,
            reference: payment.reference,
            status: payment.status
          }
        },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete payment error:", error);
      res.status(500).json({ error: "Failed to delete payment" });
    }
  });

  // ============================================================================
  // PLAN REQUESTS (Quote/Demo)
  // ============================================================================

  // Submit plan request (public route - no auth required)
  app.post("/api/plan-requests", async (req: Request, res: Response) => {
    try {
      const data = insertPlanRequestSchema.parse(req.body);
      
      // Validate business email (not free email providers)
      const freeEmailProviders = [
        'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com',
        'aol.com', 'icloud.com', 'mail.com', 'protonmail.com',
        'yandex.com', 'zoho.com', 'gmx.com'
      ];
      
      const emailDomain = data.businessEmail.split('@')[1]?.toLowerCase();
      if (freeEmailProviders.includes(emailDomain)) {
        return res.status(400).json({ 
          error: "Please use a business email address (not a free email provider)" 
        });
      }

      const request = await storage.createPlanRequest(data);
      res.json(request);
    } catch (error: any) {
      console.error("Create plan request error:", error);
      if (error.name === "ZodError") {
        return res.status(400).json({ error: "Invalid request data", details: error.errors });
      }
      res.status(500).json({ error: "Failed to submit request" });
    }
  });

  // Get plan requests (admin only)
  app.get("/api/admin/plan-requests", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const status = req.query.status as string | undefined;
      const requests = await storage.getPlanRequests(status);

      // Enrich with plan data
      const enrichedRequests = await Promise.all(
        requests.map(async (request) => {
          const plan = await storage.getPlan(request.planId);
          return {
            ...request,
            plan: plan ? { id: plan.id, name: plan.name, requestType: plan.requestType } : null,
          };
        })
      );

      res.json(enrichedRequests);
    } catch (error: any) {
      console.error("Get plan requests error:", error);
      res.status(500).json({ error: "Failed to fetch requests" });
    }
  });

  // Update plan request status (admin only)
  app.patch("/api/admin/plan-requests/:id/status", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const requestId = parseInt(req.params.id);
      const { status } = req.body;

      if (!status || !["PENDING", "REVIEWED", "CONTACTED", "CONVERTED", "REJECTED"].includes(status)) {
        return res.status(400).json({ error: "Invalid status" });
      }

      const updated = await storage.updatePlanRequest(requestId, { status });

      if (!updated) {
        return res.status(404).json({ error: "Request not found" });
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE_PLAN_REQUEST",
        meta: {
          entity: "plan_request",
          entityId: requestId,
          newStatus: status,
        },
      });

      res.json(updated);
    } catch (error: any) {
      console.error("Update plan request error:", error);
      res.status(500).json({ error: "Failed to update request" });
    }
  });

  // Delete user (admin only)
  app.delete("/api/admin/users/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);
      const user = await storage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      if (user.role === "admin") {
        return res.status(400).json({ error: "Cannot delete admin users" });
      }

      // Hard delete. All child rows cascade (or set null) via their FKs, except
      // sub-agents, whose `parent_user_id` has no FK — so delete them explicitly
      // first. Deleting the owner then cascades its channels (and their chats).
      const agentRows = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.parentUserId, userId));
      for (const agent of agentRows) {
        await db
          .update(schema.chatContacts)
          .set({ assignedTo: null, lastAssignedTo: null })
          .where(eq(schema.chatContacts.assignedTo, agent.id));
        await db
          .update(schema.chatContacts)
          .set({ lastAssignedTo: null })
          .where(eq(schema.chatContacts.lastAssignedTo, agent.id));
        await db.delete(users).where(eq(users.id, agent.id));
      }

      // chat_contacts.assigned_to is SET NULL, but clearing it explicitly keeps
      // the intent obvious and avoids relying on the FK alone.
      await db
        .update(schema.chatContacts)
        .set({ assignedTo: null, lastAssignedTo: null })
        .where(eq(schema.chatContacts.assignedTo, userId));
      await db
        .update(schema.chatContacts)
        .set({ lastAssignedTo: null })
        .where(eq(schema.chatContacts.lastAssignedTo, userId));

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "user",
        targetId: userId,
        action: "DELETE_USER",
        meta: {
          email: user.email,
          name: user.name,
          adminId: req.userId,
          cascadeDeletedAgents: agentRows.length,
        },
      });

      await storage.deleteUser(userId);
      console.log(`[Admin] Deleted user ${userId} (${user.email})`);

      res.json({ success: true, message: "User deleted" });
    } catch (error: any) {
      console.error("[Admin] Delete user error:", error);
      res.status(500).json({
        error: "Failed to delete user",
        message: error.message,
      });
    }
  });

  // ============================================================================
  // WHAPI SETTINGS
  // ============================================================================

  // Get WHAPI settings
  app.get("/api/whapi/settings", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const partnerToken = process.env.WHAPI_PARTNER_TOKEN || 
        (await storage.getSetting("whapi_partner_token"))?.value || "";
      const baseUrl = process.env.WHAPI_BASE || 
        (await storage.getSetting("whapi_base_url"))?.value || 
        "https://manager.whapi.cloud";
      const projectId = process.env.WHAPI_PROJECT_ID ||
        (await storage.getSetting("whapi_project_id"))?.value ||
        "";

      res.json({
        partnerToken: partnerToken ? "***" + partnerToken.slice(-4) : "", // Mask token
        baseUrl,
        projectId,
      });
    } catch (error: any) {
      console.error("Get WHAPI settings error:", error);
      res.status(500).json({ error: "Failed to get WHAPI settings" });
    }
  });

  // Update WHAPI settings
  app.put("/api/whapi/settings", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      // Validate request body
      const settingsSchema = z.object({
        partnerToken: z.string().min(1).optional(),
        baseUrl: z.string().url().optional(),
        projectId: z.string().min(1).optional(),
      });

      const validationResult = settingsSchema.safeParse(req.body);
      if (!validationResult.success) {
        return res.status(400).json({
          error: "Validation failed",
          details: validationResult.error.flatten(),
        });
      }

      const { partnerToken, baseUrl, projectId } = validationResult.data;

      if (partnerToken) {
        await storage.setSetting("whapi_partner_token", partnerToken);
      }

      if (baseUrl) {
        await storage.setSetting("whapi_base_url", baseUrl);
      }

      if (projectId) {
        await storage.setSetting("whapi_project_id", projectId);
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE_WHAPI_SETTINGS",
        meta: {
          entity: "settings",
          entityId: null,
          hasToken: !!partnerToken,
          baseUrl,
          hasProjectId: !!projectId
        },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Update WHAPI settings error:", error);
      res.status(500).json({ error: "Failed to update WHAPI settings" });
    }
  });

  // Test WHAPI connection
  app.post("/api/whapi/test", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const { testWhapiConnection } = await import("./whapi");
      const result = await testWhapiConnection();
      res.json(result);
    } catch (error: any) {
      console.error("Test WHAPI connection error:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  });

  // ============================================================================
  // WHATSAPP COEXISTENCE SETTINGS (WAIA Connect)
  // ============================================================================

  // Get Coexistence settings (masked)
  app.get("/api/admin/waia/settings", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const { apiKey, baseUrl, webhookSecret } = await waia.getWaiaConfig();
      const appOrigin = process.env.APP_ORIGIN || "https://wt.omniplus-bh.com";
      res.json({
        apiKey: waia.maskSecret(apiKey, "wc_"),
        webhookSecret: waia.maskSecret(webhookSecret, "whsec_"),
        baseUrl,
        hasApiKey: !!apiKey,
        hasWebhookSecret: !!webhookSecret,
        webhookEndpoint: `${appOrigin}/webhooks/waia`,
      });
    } catch (error: any) {
      console.error("Get Coexistence settings error:", error);
      res.status(500).json({ error: "Failed to get Coexistence settings" });
    }
  });

  // Update Coexistence settings (empty values keep the existing one)
  app.put("/api/admin/waia/settings", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const settingsSchema = z.object({
        apiKey: z.string().optional(),
        webhookSecret: z.string().optional(),
        baseUrl: z.string().url().optional().or(z.literal("")),
      });
      const validationResult = settingsSchema.safeParse(req.body);
      if (!validationResult.success) {
        return res.status(400).json({
          error: "Validation failed",
          details: validationResult.error.flatten(),
        });
      }

      const { apiKey, webhookSecret, baseUrl } = validationResult.data;

      if (apiKey) await storage.setSetting("waia_api_key", apiKey);
      if (webhookSecret) await storage.setSetting("waia_webhook_secret", webhookSecret);
      if (baseUrl) await storage.setSetting("waia_base_url", baseUrl);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE_WAIA_SETTINGS",
        meta: { hasApiKey: !!apiKey, hasWebhookSecret: !!webhookSecret, baseUrl: !!baseUrl },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Update Coexistence settings error:", error);
      res.status(500).json({ error: "Failed to update Coexistence settings" });
    }
  });

  // Test the Coexistence API key (GET /connections)
  app.post("/api/admin/waia/test", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const cfg = await waia.getWaiaConfig();
      const result = await waia.testConnection(cfg);
      res.json(result);
    } catch (error: any) {
      console.error("Test Coexistence connection error:", error);
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  // Create the account-wide webhook and store the signing secret (shown once)
  app.post("/api/admin/waia/webhook", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const cfg = await waia.getWaiaConfig();
      if (!cfg.apiKey) {
        return res.status(400).json({ error: "Save an API key first" });
      }

      const appOrigin = process.env.APP_ORIGIN || "https://wt.omniplus-bh.com";
      const url = (req.body?.url as string) || `${appOrigin}/webhooks/waia`;
      const data = await waia.createWebhook(cfg, {
        url,
        events: [...waia.WAIA_WEBHOOK_EVENTS],
      });

      const secret: string | undefined =
        data?.webhook?.secret ?? data?.secret ?? data?.data?.secret;
      if (secret) {
        await storage.setSetting("waia_webhook_secret", secret);
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "CREATE_WAIA_WEBHOOK",
        meta: { url, webhookId: data?.webhook?.id ?? data?.id ?? null, hasSecret: !!secret },
      });

      res.json({
        success: true,
        url,
        webhookId: data?.webhook?.id ?? data?.id ?? null,
        hasSecret: !!secret,
        secret: secret ? waia.maskSecret(secret, "whsec_") : null,
      });
    } catch (error: any) {
      console.error("Create Coexistence webhook error:", error);
      res.status(500).json({ error: error.message || "Failed to create webhook" });
    }
  });


  // ============================================================================
  // ADMIN PLAN MANAGEMENT
  // ============================================================================

  // Get all plans (admin view - includes unpublished)
  app.get("/api/admin/plans", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const allPlans = await storage.getPlans();
      res.json(allPlans);
    } catch (error: any) {
      console.error("Get admin plans error:", error);
      res.status(500).json({ error: "Failed to fetch plans" });
    }
  });

  // Create new plan
  app.post("/api/admin/plans", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const validationResult = insertPlanSchema.safeParse(req.body);
      if (!validationResult.success) {
        return res.status(400).json({
          error: "Validation failed",
          details: validationResult.error.flatten(),
        });
      }

      const plan = await storage.createPlan(validationResult.data);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "plan",
        targetId: plan.id,
        action: "CREATE_PLAN",
        meta: { planName: plan.name },
      });

      res.json(plan);
    } catch (error: any) {
      console.error("Create plan error:", error);
      res.status(500).json({ error: "Failed to create plan" });
    }
  });

  // Update plan
  app.put("/api/admin/plans/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const planId = parseInt(req.params.id);
      
      console.log("[PlanUpdate] Received request body keys:", Object.keys(req.body));
      console.log("[PlanUpdate] isPopular in request:", req.body.isPopular);
      console.log("[PlanUpdate] enabledBillingPeriods in request:", req.body.enabledBillingPeriods);
      console.log("[PlanUpdate] Discount percentages:", {
        quarterly: req.body.quarterlyDiscountPercent,
        semiAnnual: req.body.semiAnnualDiscountPercent,
        annual: req.body.annualDiscountPercent,
      });
      
      const plan = await storage.updatePlan(planId, req.body);
      if (!plan) {
        return res.status(404).json({ error: "Plan not found" });
      }
      
      console.log("[PlanUpdate] After update, plan.isPopular:", plan.isPopular);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "plan",
        targetId: plan.id,
        action: "UPDATE_PLAN",
        meta: { planName: plan.name, changes: req.body },
      });

      res.json(plan);
    } catch (error: any) {
      console.error("Update plan error:", error);
      res.status(500).json({ error: "Failed to update plan" });
    }
  });

  // Duplicate plan
  app.post("/api/admin/plans/:id/duplicate", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const planId = parseInt(req.params.id);
      
      const original = await storage.getPlan(planId);
      if (!original) {
        return res.status(404).json({ error: "Plan not found" });
      }

      // When duplicating, remove PayPal from payment methods since PayPal Plan ID must be unique
      // Admin will need to add PayPal and set a new PayPal Plan ID if needed
      const originalPaymentMethods = Array.isArray(original.paymentMethods) 
        ? original.paymentMethods as string[]
        : [];
      const duplicatePaymentMethods = originalPaymentMethods.filter((method: string) => method !== "paypal");
      
      const duplicated = await storage.createPlan({
        name: `${original.name} (Copy)`,
        currency: original.currency,
        price: original.price,
        displayCurrency: (original as any).displayCurrency,
        displayPrice: (original as any).displayPrice,
        billingPeriod: original.billingPeriod,
        requestType: original.requestType,
        paymentMethods: duplicatePaymentMethods as any, // Remove PayPal - admin must add with new Plan ID
        paypalPlanId: null, // Reset PayPal Plan ID for duplicates (must be unique per plan)
        published: false,
        publishedOnHomepage: original.publishedOnHomepage,
        sortOrder: original.sortOrder + 1,
        dailyMessagesLimit: original.dailyMessagesLimit,
        bulkMessagesLimit: original.bulkMessagesLimit,
        channelsLimit: original.channelsLimit,
        allowedChannelTypes: normalizeAllowedChannelTypes(original.allowedChannelTypes),
        apiAccess: original.apiAccess,
        branchLimit: original.branchLimit,
        chatbotsLimit: original.chatbotsLimit,
        phonebookLimit: original.phonebookLimit,
        maxImageSizeMB: original.maxImageSizeMB,
        maxVideoSizeMB: original.maxVideoSizeMB,
        maxDocumentSizeMB: original.maxDocumentSizeMB,
        pageAccess: original.pageAccess as any,
        features: original.features as any,
        featureFlags: (original as any).featureFlags as any,
        quarterlyDiscountPercent: original.quarterlyDiscountPercent,
        semiAnnualDiscountPercent: original.semiAnnualDiscountPercent,
        annualDiscountPercent: original.annualDiscountPercent,
        enabledBillingPeriods: original.enabledBillingPeriods as any,
        isPopular: false, // Reset popular flag for duplicates
      });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "plan",
        targetId: duplicated.id,
        action: "DUPLICATE_PLAN",
        meta: { originalPlanId: planId, newPlanName: duplicated.name },
      });

      res.json(duplicated);
    } catch (error: any) {
      console.error("Duplicate plan error:", error);
      res.status(500).json({ error: "Failed to duplicate plan" });
    }
  });

  // Toggle publish status
  app.patch("/api/admin/plans/:id/publish", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const planId = parseInt(req.params.id);
      const { published } = req.body;
      
      const plan = await storage.updatePlan(planId, { published });
      if (!plan) {
        return res.status(404).json({ error: "Plan not found" });
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "plan",
        targetId: plan.id,
        action: published ? "PUBLISH_PLAN" : "UNPUBLISH_PLAN",
        meta: { planName: plan.name },
      });

      res.json(plan);
    } catch (error: any) {
      console.error("Toggle plan publish error:", error);
      res.status(500).json({ error: "Failed to toggle plan publish status" });
    }
  });

  // Delete plan
  app.delete("/api/admin/plans/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const planId = parseInt(req.params.id);
      
      const plan = await storage.getPlan(planId);
      if (!plan) {
        return res.status(404).json({ error: "Plan not found" });
      }

      console.log(`[DELETE Plan] Attempting to delete plan ID ${planId}: ${plan.name}`);

      try {
        await storage.deletePlan(planId);
        console.log(`[DELETE Plan] Successfully deleted plan ID ${planId}`);

        await storage.createAuditLog({
          actorUserId: req.userId!,
          targetType: "plan",
          targetId: planId,
          action: "DELETE_PLAN",
          meta: { planName: plan.name },
        });

        res.json({ success: true });
      } catch (deleteError: any) {
        if (deleteError.code === '23503') {
          console.log(`[DELETE Plan] Cannot delete plan ${planId} - has related records`);
          return res.status(400).json({ 
            error: "Cannot delete this plan because it has active subscriptions, offline payments, or plan requests. Please remove or reassign those first." 
          });
        }
        throw deleteError;
      }
    } catch (error: any) {
      console.error("Delete plan error:", error);
      res.status(500).json({ error: "Failed to delete plan" });
    }
  });

  // ============================================================================
  // ADMIN COUPON MANAGEMENT
  // ============================================================================

  // Get all coupons
  app.get("/api/admin/coupons", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const coupons = await storage.getCoupons();
      res.json(coupons);
    } catch (error: any) {
      console.error("Get coupons error:", error);
      res.status(500).json({ error: "Failed to fetch coupons" });
    }
  });

  // Create new coupon
  app.post("/api/admin/coupons", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      console.log("Creating coupon with data:", JSON.stringify(req.body, null, 2));
      const validationResult = insertCouponSchema.safeParse(req.body);
      if (!validationResult.success) {
        console.error("Coupon validation failed:", JSON.stringify(validationResult.error.flatten(), null, 2));
        return res.status(400).json({
          error: "Validation failed",
          details: validationResult.error.flatten(),
        });
      }

      const coupon = await storage.createCoupon(validationResult.data);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "coupon",
        targetId: coupon.id,
        action: "CREATE_COUPON",
        meta: { code: coupon.code, discountPercent: coupon.discountPercent },
      });

      res.json(coupon);
    } catch (error: any) {
      console.error("Create coupon error:", error);
      if (error.code === "23505") {
        return res.status(400).json({ error: "Coupon code already exists" });
      }
      res.status(500).json({ error: "Failed to create coupon" });
    }
  });

  // Update coupon
  app.patch("/api/admin/coupons/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const couponId = parseInt(req.params.id);
      
      const updateData = { ...req.body };
      if (updateData.expiresAt) {
        updateData.expiresAt = new Date(updateData.expiresAt);
      }
      
      const coupon = await storage.updateCoupon(couponId, updateData);
      if (!coupon) {
        return res.status(404).json({ error: "Coupon not found" });
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "coupon",
        targetId: coupon.id,
        action: "UPDATE_COUPON",
        meta: { code: coupon.code, changes: req.body },
      });

      res.json(coupon);
    } catch (error: any) {
      console.error("Update coupon error:", error);
      res.status(500).json({ error: "Failed to update coupon" });
    }
  });

  // Delete coupon
  app.delete("/api/admin/coupons/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const couponId = parseInt(req.params.id);
      
      const coupon = await storage.getCoupon(couponId);
      if (!coupon) {
        return res.status(404).json({ error: "Coupon not found" });
      }

      await storage.deleteCoupon(couponId);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        targetType: "coupon",
        targetId: couponId,
        action: "DELETE_COUPON",
        meta: { code: coupon.code },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete coupon error:", error);
      res.status(500).json({ error: "Failed to delete coupon" });
    }
  });

  // Validate coupon (public endpoint for users)
  app.post("/api/validate-coupon", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { code, planId } = req.body;
      
      if (!code || !planId) {
        return res.status(400).json({ error: "Code and planId are required" });
      }

      const result = await storage.validateCoupon(code, req.userId!, planId);
      res.json(result);
    } catch (error: any) {
      console.error("Validate coupon error:", error);
      res.status(500).json({ error: "Failed to validate coupon" });
    }
  });

  // Validate coupon (alternate endpoint for frontend consistency)
  app.post("/api/coupons/validate", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { code, planId } = req.body;
      
      if (!code || !planId) {
        return res.status(400).json({ error: "Code and planId are required" });
      }

      const result = await storage.validateCoupon(code, req.userId!, planId);
      console.log("Coupon validation result:", JSON.stringify(result, null, 2));
      res.json(result);
    } catch (error: any) {
      console.error("Validate coupon error:", error);
      res.status(500).json({ error: "Failed to validate coupon" });
    }
  });

  // ============================================================================
  // WEBHOOKS
  // ============================================================================

  // Helper function to manage chat labels asynchronously (fire-and-forget)
  async function handleChatLabelAsync(
    userId: number,
    workflowId: number,
    channelToken: string,
    chatId: string,
    labelType: 'chatbot' | 'inquiry'
  ) {
    try {
      // Get user settings
      const user = await storage.getUser(userId);
      if (!user || !user.labelManagementAllowed) {
        return; // Label management disabled for this user by admin
      }
      
      // Check if label management is enabled at plan level
      const subscription = await storage.getActiveSubscriptionForUser(userId);
      if (!subscription) {
        return; // No subscription
      }
      const plan = await storage.getPlan(subscription.planId);
      if (!plan || !(plan as any).labelManagementEnabled) {
        return; // Label management not enabled in plan
      }
      
      // Get workflow settings
      const [workflow] = await db.select().from(workflows).where(eq(workflows.id, workflowId)).limit(1);
      if (!workflow || !workflow.labelManagementEnabled) {
        return; // Label management not enabled for this workflow
      }
      
      // Check if labels are configured
      if (!user.chatbotLabelId && !user.inquiryLabelId) {
        return; // Labels not synced yet
      }
      
      // Call the async label manager (fire-and-forget)
      const { manageChatLabelAsync } = await import("./whapi");
      manageChatLabelAsync(
        channelToken,
        chatId,
        labelType,
        user.chatbotLabelId,
        user.inquiryLabelId,
        { 
          userId, 
          chatbotLabelName: user.chatbotLabelName || "Chatbot",
          inquiryLabelName: user.inquiryLabelName || "Inquiries"
        }
      );
    } catch (error: any) {
      console.error(`[Label Management] Error in handleChatLabelAsync: ${error.message}`);
      // Don't throw - label management should never block chatbot functionality
    }
  }

  // WAIA Connect incoming webhook (account-wide; routed by connection.externalId)
  app.post("/webhooks/waia", async (req: Request, res: Response) => {
    try {
      const payload = req.body as any;
      const event = waia.normalizeWebhook(payload);

      const cfg = await waia.getWaiaConfig();
      if (!cfg.webhookSecret) {
        console.error("[WAIA Webhook] No webhook secret configured (WAIA_WEBHOOK_SECRET)");
        return res.status(503).json({ error: "Webhook secret not configured" });
      }

      const raw = req.rawBody as Buffer | undefined;
      const timestamp = req.header("X-Connect-Timestamp");
      const signature = req.header("X-Connect-Signature-256");
      if (!waia.verifyWaiaSignature(raw, timestamp, signature, cfg.webhookSecret)) {
        return res.status(401).json({ error: "Invalid signature" });
      }

      // Dedupe on the envelope id (evt_…), which is stable across retries.
      if (event.eventId) {
        const existing = await storage.getWebhookEvent("waia", event.eventId);
        if (existing) {
          return res.json({ success: true, duplicate: true });
        }
        await storage.createWebhookEvent({
          provider: "waia",
          eventId: event.eventId,
          eventType: event.type || "unknown",
          payload,
        });
      }

      const connection = event.connection;
      const externalId: string | null =
        event.externalId || event.data?.externalId || null;

      // Resolve the channel: externalId "ch_<id>" first, then the connection id.
      let channel: any = null;
      if (externalId && externalId.startsWith("ch_")) {
        const id = parseInt(externalId.slice(3), 10);
        if (!isNaN(id)) channel = await storage.getChannel(id);
      }
      if (!channel && connection?.id) {
        const [byConnection] = await db
          .select()
          .from(schema.channels)
          .where(eq(schema.channels.waiaConnectionId, connection.id))
          .limit(1);
        channel = byConnection;
      }

      if (!channel) {
        // Unknown channel — acknowledge so WAIA stops retrying.
        return res.json({ success: true, ignored: "no_channel" });
      }

      switch (event.type) {
        case "connection.created": {
          // Pull Meta ids / display phone from the connection detail (best effort).
          let phoneNumberId: string | null = null;
          let displayPhone: string | null = null;
          if (connection?.id && cfg.apiKey) {
            try {
              const detail = await waia.getConnection(cfg, connection.id);
              const c = detail?.connection ?? detail;
              phoneNumberId = c?.phoneNumberId ?? null;
              displayPhone = c?.displayPhone ?? null;
            } catch (err: any) {
              console.error("[WAIA Webhook] connection detail fetch failed:", err.message);
            }
          }

          await storage.updateChannel(channel.id, {
            waiaConnectionId: connection?.id ?? null,
            waiaPhoneNumberId: phoneNumberId,
            waiaDisplayPhone: displayPhone,
            waiaStatus: "CONNECTED",
            waiaConnectedAt: new Date(),
            phone: connection?.phoneNumber || displayPhone || channel.phone,
            authStatus: "AUTHORIZED",
            // `status` stays as-is: only the admin's day extension activates a
            // channel and deducts the user's balance (see PATCH /extend).
          });
          console.log(`[WAIA] connection.created channel=${channel.id} conn=${connection?.id}`);
          break;
        }

        case "connection.status_changed": {
          const status = String(event.data?.status || "").toLowerCase();
          if (status === "connected") {
            await storage.updateChannel(channel.id, {
              waiaStatus: "CONNECTED",
              authStatus: "AUTHORIZED",
            });
          } else {
            await storage.updateChannel(channel.id, {
              waiaStatus: status ? status.toUpperCase() : "DISCONNECTED",
              authStatus: "PENDING",
            });
          }
          console.log(
            `[WAIA] connection.status_changed channel=${channel.id} status=${status} cause=${event.data?.cause ?? "n/a"}`
          );
          break;
        }

        case "connection.disconnected": {
          await storage.updateChannel(channel.id, {
            waiaStatus: "DISCONNECTED",
            authStatus: "PENDING",
          });
          console.log(
            `[WAIA] connection.disconnected channel=${channel.id} reason=${event.data?.reason ?? "n/a"}`
          );
          break;
        }

        case "message.received": {
          // Inbound activity for a suspended account is dropped (the account
          // cannot see or act on it). Ack so the provider does not retry.
          if (await isTenantBlocked(channel.userId)) {
            console.log(`[WAIA] message.received ignored for channel=${channel.id}: the account is suspended`);
            return res.json({ success: true, ignored: "account_suspended" });
          }

          const message = event.data?.message;
          const from = message?.from || event.data?.contacts?.[0]?.wa_id || "unknown";
          console.log(
            `[WAIA] message.received channel=${channel.id} from ${from}: ${String(message?.text?.body ?? "").slice(0, 200)}`
          );
          // NOTE: full workflow routing (button replies → nodes) is a later
          // increment; this endpoint stores the raw event and logs the inbound.
          break;
        }

        case "message.echo": {
          console.log(`[WAIA] message.echo channel=${channel.id} origin=${event.data?.origin ?? "n/a"}`);
          break;
        }

        case "message.status": {
          const data = event.data || {};
          console.log(
            `[WAIA] message.status channel=${channel.id} id=${data.messageId} connectId=${data.connectMessageId} status=${data.status}`
          );

          const incoming = waia.messageStatusFromWaia(data.status);
          if (!incoming) break;

          // A send returns our opaque `msg_…` (stored as providerMessageId). A
          // delivery receipt carries it as `connectMessageId`; a rejected send
          // puts it in `messageId`. Try both.
          const providerIds = [data.connectMessageId, data.messageId].filter(Boolean) as string[];
          let message: any = null;
          for (const pid of providerIds) {
            message = await storage.getMessageByProviderId(pid);
            if (message) break;
          }

          if (!message) {
            // A phone-sent (`origin: "device"`) receipt has no local message.
            console.log(
              `[WAIA] message.status no local message for ${providerIds.join(", ") || "(no id)"} origin=${data.origin ?? "n/a"}`
            );
            break;
          }

          // Never move a message backwards (e.g. a late "sent" after "read"),
          // and never overwrite a reply.
          const currentRank = waia.MESSAGE_STATUS_RANK[message.status] ?? 0;
          const nextRank = waia.MESSAGE_STATUS_RANK[incoming] ?? 0;
          if (message.status === "REPLIED" || nextRank < currentRank) {
            console.log(
              `[WAIA] message.status ignoring stale ${data.status} for message=${message.id} (current ${message.status})`
            );
            break;
          }

          const at = data.timestamp ? new Date(data.timestamp) : new Date();
          const update: any = { status: incoming };
          if (incoming === "SENT") {
            update.sentAt = message.sentAt || at;
          } else if (incoming === "DELIVERED") {
            update.sentAt = message.sentAt || at;
            update.deliveredAt = message.deliveredAt || at;
          } else if (incoming === "READ") {
            update.sentAt = message.sentAt || at;
            update.deliveredAt = message.deliveredAt || at;
            update.readAt = message.readAt || at;
          } else if (incoming === "FAILED") {
            // Keep the raw provider text for admins on the channel, but store a
            // neutral version on the message the end user can see in the Outbox.
            const rawReason = waia.messageFailureReason(data);
            update.error = publicProviderErrorText(rawReason);
            await storage.updateChannel(channel.id, { lastError: rawReason });
          }

          // Any successful delivery clears a stale channel-level failure.
          if (incoming !== "FAILED" && channel.lastError) {
            await storage.updateChannel(channel.id, { lastError: null });
          }

          await storage.updateMessage(message.id, update);
          await recalcJobFromMessages(message.jobId);
          console.log(
            `[WAIA] message.status updated message=${message.id} -> ${incoming}${update.error ? ` (${update.error})` : ""}`
          );
          break;
        }

        case "history.synced":
        case "history.batch":
        case "history.completed":
        case "history.dropped": {
          // historyDelivery=true is requested at onboarding. Batch import is a
          // follow-up; acknowledge so WAIA can release the stored batches.
          console.log(`[WAIA] ${event.type} channel=${channel.id}`);
          break;
        }

        default:
          console.log(`[WAIA] ${event.type} channel=${channel.id} (ignored)`);
      }

      res.json({ success: true });
    } catch (error: any) {
      console.error("[WAIA Webhook] error:", error);
      res.status(500).json({ error: "Webhook processing failed" });
    }
  });


  // WHAPI incoming message webhook (user-specific)
  app.post("/webhooks/whapi/:userId/:webhookToken", async (req: Request, res: Response) => {
    try {
      const { userId, webhookToken } = req.params;
      const webhookPayload = req.body;

      // CRITICAL: Log the raw webhook payload for debugging
      console.log(`\n${"=".repeat(80)}`);
      console.log(`[WORKFLOW WEBHOOK] Received for user ${userId} at ${new Date().toISOString()}`);
      console.log(`[WORKFLOW WEBHOOK] Token: ${webhookToken.substring(0, 8)}...`);
      console.log(`[WORKFLOW WEBHOOK] Full token: ${webhookToken}`);
      console.log(`[WORKFLOW WEBHOOK] Event type: ${webhookPayload.event?.type || 'unknown'}`);
      
      // Log message details if present
      const msg = webhookPayload.messages?.[0];
      if (msg) {
        console.log(`[WORKFLOW WEBHOOK] Message type: ${msg.type}`);
        console.log(`[WORKFLOW WEBHOOK] Reply type: ${msg.reply?.type || 'none'}`);
        console.log(`[WORKFLOW WEBHOOK] From: ${msg.from}`);
        console.log(`[WORKFLOW WEBHOOK] Has context.quoted_id: ${!!msg.context?.quoted_id}`);
        if (msg.reply?.type === 'buttons_reply') {
          console.log(`[WORKFLOW WEBHOOK] CAROUSEL/BUTTON CLICK DETECTED!`);
          console.log(`[WORKFLOW WEBHOOK] Button ID: ${msg.reply.buttons_reply?.id}`);
          console.log(`[WORKFLOW WEBHOOK] Button title: ${msg.reply.buttons_reply?.title}`);
        }
        if (msg.reply?.type === 'list_reply') {
          console.log(`[WORKFLOW WEBHOOK] LIST CLICK DETECTED!`);
          console.log(`[WORKFLOW WEBHOOK] List ID: ${msg.reply.list_reply?.id}`);
          console.log(`[WORKFLOW WEBHOOK] List title: ${msg.reply.list_reply?.title}`);
        }
      }
      
      console.log(`[WORKFLOW WEBHOOK] Full payload:`, JSON.stringify(webhookPayload, null, 2));
      console.log(`${"=".repeat(80)}\n`);

      // Validate user and get workflow (active or inactive)
      const workflow = await db
        .select()
        .from(workflows)
        .where(
          and(
            eq(workflows.userId, parseInt(userId)),
            eq(workflows.webhookToken, webhookToken)
          )
        )
        .limit(1);

      if (!workflow || workflow.length === 0) {
        // Log more details about why the token is invalid
        console.error(`[WORKFLOW WEBHOOK] INVALID TOKEN!`);
        console.error(`[WORKFLOW WEBHOOK] User ID: ${userId}, Token: ${webhookToken}`);
        
        // Check if user has ANY workflows to help debug
        const userWorkflows = await db
          .select({ id: workflows.id, name: workflows.name, token: workflows.webhookToken })
          .from(workflows)
          .where(eq(workflows.userId, parseInt(userId)));
        
        console.error(`[WORKFLOW WEBHOOK] User ${userId} has ${userWorkflows.length} workflows with tokens:`);
        userWorkflows.forEach((wf, idx) => {
          console.error(`  [${idx + 1}] Workflow "${wf.name}" (ID: ${wf.id}): ${wf.token?.substring(0, 8)}...${wf.token?.slice(-4)}`);
        });
        
        return res.status(401).json({ error: "Invalid webhook token" });
      }

      const workflowRecord = workflow[0];

      // A suspended (or banned) owner must not keep running automations on its
      // behalf: skip and ack, so WHAPI stops retrying and no message is sent.
      if (await isTenantBlocked(workflowRecord.userId)) {
        console.log(`[WORKFLOW WEBHOOK] Ignored for user ${workflowRecord.userId}: the account is suspended.`);
        return res.json({ success: true, ignored: "account_suspended" });
      }

      // Resolve the receiving channel and fail closed while it is inactive
      // (paused/expired/stopped/unauthorized). This runs before any workflow
      // state writes or execution logs so inactive channels do no work.
      const whapiChannelId = String(webhookPayload.channel_id ?? "").trim();
      let inboundChannelId: number | null = null;
      if (whapiChannelId) {
        const [matchedChannel] = await db
          .select({
            id: schema.channels.id,
            status: schema.channels.status,
            authStatus: schema.channels.authStatus,
            expiresAt: schema.channels.expiresAt,
            stopped: schema.channels.stopped,
            whapiStatus: schema.channels.whapiStatus,
          })
          .from(schema.channels)
          .where(
            and(
              eq(schema.channels.whapiChannelId, whapiChannelId),
              eq(schema.channels.userId, workflowRecord.userId)
            )
          )
          .limit(1);

        if (!matchedChannel) {
          console.log(`[WORKFLOW WEBHOOK] Skipped message for unknown channel ${whapiChannelId}.`);
          return res.json({ success: true, ignored: "unknown_channel" });
        }

        const inactiveReason = inboundChannelInactiveReason(matchedChannel);
        if (inactiveReason) {
          console.log(
            `[Inbox] Skipped message for inactive channel ${matchedChannel.id} (${inactiveReason}).`
          );
          return res.json({ success: true, ignored: "inactive_channel" });
        }
        inboundChannelId = matchedChannel.id;
      } else {
        // Legacy/test payloads without channel_id fall back to any active
        // channel, matching the sender fallback. Still fail closed when none.
        const userChannels = await db
          .select({
            status: schema.channels.status,
            authStatus: schema.channels.authStatus,
            expiresAt: schema.channels.expiresAt,
            stopped: schema.channels.stopped,
            whapiStatus: schema.channels.whapiStatus,
          })
          .from(schema.channels)
          .where(eq(schema.channels.userId, workflowRecord.userId));
        if (!userChannels.some((channel) => isInboundChannelActive(channel))) {
          console.log(
            `[WORKFLOW WEBHOOK] Skipped message for user ${workflowRecord.userId}: no active channel.`
          );
          return res.json({ success: true, ignored: "inactive_channel" });
        }
      }
      
      // If workflow is not active, log but don't send responses
      if (!workflowRecord.isActive) {
        console.log(`Workflow ${workflowRecord.id} is inactive. Logging message but not sending responses.`);
        
        // Log the webhook for debugging purposes
        await db.insert(workflowExecutions).values({
          workflowId: workflowRecord.id,
          phone: webhookPayload.messages?.[0]?.from || "unknown",
          messageType: "other",
          triggerData: webhookPayload,
          responsesSent: [],
          status: "SUCCESS",
          errorMessage: "Workflow inactive - message logged only",
        });
        
        return res.json({ success: true, message: "Workflow is inactive. Message logged only." });
      }

      const activeWorkflow = workflowRecord;

      // Extract message data from WHAPI webhook payload
      // WHAPI sends: { messages: [{ from, type, text: {body}, button: {id} }] }
      const incomingMessage = webhookPayload.messages?.[0];
      
      if (!incomingMessage) {
        return res.json({ success: true, message: "No message to process" });
      }

      // CRITICAL: Ignore outbound messages (from_me === true)
      // Only process inbound user messages
      if (incomingMessage.from_me === true) {
        console.log("Ignoring outbound message (from_me === true)");
        return res.json({ success: true, message: "Outbound message ignored" });
      }

      // CRITICAL BUG FIX: Ignore system events, status updates, and non-message webhooks
      // Only process genuine inbound messages with content
      const hasTextContent = incomingMessage.text?.body && incomingMessage.text.body.trim().length > 0;
      const hasButtonReply = incomingMessage.reply?.type === "buttons_reply" || 
                            incomingMessage.reply?.type === "list_reply" || 
                            incomingMessage.button?.id;
      
      // If no text content AND no button reply, this is likely a system event/status update
      if (!hasTextContent && !hasButtonReply) {
        console.log("Ignoring system event/status update (no text content or button reply):", {
          type: incomingMessage.type,
          hasText: !!incomingMessage.text,
          hasReply: !!incomingMessage.reply,
          hasButton: !!incomingMessage.button
        });
        return res.json({ success: true, message: "System event ignored" });
      }

      // Extract phone from chat_id (format: "PHONE@s.whatsapp.net")
      // Example: "97339116526@s.whatsapp.net" -> "97339116526"
      const chatId = incomingMessage.chat_id || "";
      const phone = chatId.split('@')[0]; // Extract phone number before @

      // `inboundChannelId` was resolved (and gated) from the WHAPI `channel_id`
      // above, so outbound replies go out on the number the customer messaged.
      
      // CRITICAL: Detect and filter group messages
      // Private chats: xxxx@s.whatsapp.net
      // Group chats: xxxx@g.us
      const isGroupChat = chatId.endsWith('@g.us');
      
      if (isGroupChat) {
        console.log(`Ignoring group message from chat_id: ${chatId}`);
        return res.json({ success: true, message: "Group messages are not supported by workflows" });
      }

      // A live workflow turn means the chatbot is now handling this chat (drives
      // the Inbox "Chatbot" filter). A human reply clears it.
      void setChatBotActive(activeWorkflow.userId, phone, true);

      // Determine message type and extract button/list ID
      let messageType: "text" | "button_reply" | "other" = "other";
      let rawButtonId = "";
      
      // Handle button replies (both new and legacy formats)
      if (incomingMessage.reply?.type === "buttons_reply") {
        messageType = "button_reply";
        // WHAPI format: reply.buttons_reply.id (note the 's' in buttons_reply)
        rawButtonId = incomingMessage.reply.buttons_reply?.id || "";
      } else if (incomingMessage.button?.id) {
        // Legacy format fallback
        messageType = "button_reply";
        rawButtonId = incomingMessage.button.id;
      } else if (incomingMessage.reply?.type === "list_reply") {
        messageType = "button_reply"; // Treat list replies like button replies for routing
        rawButtonId = incomingMessage.reply.list_reply?.id || "";
      } else if (incomingMessage.text) {
        messageType = "text";
      }
      
      // Extract the ID after the colon (e.g., "ButtonsV3:r1" -> "r1", "ListV3:r2" -> "r2")
      const buttonId = rawButtonId.includes(':') ? rawButtonId.split(':').pop() || "" : rawButtonId;
      
      const textBody = incomingMessage.text?.body || "";
      
      console.log(`Message type: ${messageType}, Raw ID: ${rawButtonId}, Extracted ID: ${buttonId}`);

      // ============================================================================
      // SUBSCRIBER TRACKING: Check if button title matches subscribe/unsubscribe keywords
      // ============================================================================
      if (messageType === "button_reply" && phone) {
        try {
          // Extract button title from various WHAPI formats
          let buttonTitle = "";
          
          if (incomingMessage.reply?.type === "buttons_reply") {
            buttonTitle = incomingMessage.reply.buttons_reply?.title || "";
          } else if (incomingMessage.reply?.type === "list_reply") {
            buttonTitle = incomingMessage.reply.list_reply?.title || "";
          } else if (incomingMessage.button?.text) {
            buttonTitle = incomingMessage.button.text;
          }
          
          // If we extracted a button title, check against keywords
          if (buttonTitle && buttonTitle.trim().length > 0) {
            const buttonTitleNormalized = buttonTitle.trim();
            
            // Load subscriber keywords from settings
            const keywordsSetting = await storage.getSetting("subscriber_keywords");
            const keywords = keywordsSetting?.value 
              ? JSON.parse(keywordsSetting.value) 
              : { subscribe: ["Subscribe"], unsubscribe: ["Unsubscribe"] };
            
            // Check if button title matches any subscribe keyword (case-insensitive)
            const matchesSubscribe = keywords.subscribe.some((kw: string) => 
              kw.toLowerCase() === buttonTitleNormalized.toLowerCase()
            );
            
            // Check if button title matches any unsubscribe keyword (case-insensitive)
            const matchesUnsubscribe = keywords.unsubscribe.some((kw: string) => 
              kw.toLowerCase() === buttonTitleNormalized.toLowerCase()
            );
            
            // If keyword matches, upsert subscriber
            if (matchesSubscribe || matchesUnsubscribe) {
              const status = matchesSubscribe ? 'subscribed' : 'unsubscribed';
              
              await storage.upsertSubscriber({
                userId: activeWorkflow.userId,
                phone: phone,
                name: "", // Default empty name, can be edited later
                status: status
              });
              
              console.log(`[Subscriber] ${phone} ${status} via button: "${buttonTitle}"`);
            }
          }
        } catch (subscriberError: any) {
          // Log error but don't fail the webhook - subscriber tracking is non-critical
          console.error(`[Subscriber] Error processing subscriber: ${subscriberError.message}`);
        }
      }

      // ============================================================================
      // BOOKING FLOW HANDLER: Process booking step responses
      // Phase 4A-3b-1: the booking state machine lives in
      // ./workflows/booking-engine. This block only loads the conversation row,
      // resolves the WhatsApp channel and delegates. The silent 200 when no
      // channel can deliver is preserved.
      // ============================================================================
      if (messageType === "button_reply" && buttonId.startsWith("booking_")) {
        try {
          console.log(`[Booking] Processing booking response: ${buttonId}`);

          // Get current conversation state to check booking state.
          const [currentState] = await db
            .select()
            .from(conversationStates)
            .where(and(
              eq(conversationStates.phone, phone),
              eq(conversationStates.workflowId, activeWorkflow.id)
            ))
            .limit(1);

          const bookingContext = (currentState?.context || null) as any;

          if (
            currentState &&
            bookingContext &&
            (bookingContext.bookingState || bookingContext.checkBookingsState)
          ) {
            // Get the channel that received this message for sending replies.
            const activeChannel = await resolveSendChannel(activeWorkflow.userId, inboundChannelId);

            if (!activeChannel?.whapiChannelToken) {
              console.error(`[Booking] No active channel for user ${activeWorkflow.userId}`);
              return res.status(200).json({ success: true });
            }

            const bookingResult = await runBookingStep(
              buildWhatsAppBookingEngine({
                userId: activeWorkflow.userId,
                workflowId: activeWorkflow.id,
                definition: (activeWorkflow.definitionJson || {}) as any,
                customerPhone: phone,
                conversationStateId: currentState.id,
                activeChannel,
              }),
              { type: "button", buttonId },
              bookingContext
            );

            // Any recognised booking button is terminal for the webhook: the
            // historical code never fell through to normal button routing.
            if (bookingResult.handled) {
              return res.status(200).json({ success: true });
            }
          }
        } catch (bookingError: any) {
          console.error(`[Booking] Error processing booking flow: ${bookingError.message}`);
          // Return success to prevent falling through to button routing.
          // The error is logged but we do not want to process this as a
          // regular button click.
          return res.status(200).json({ success: true, error: "Booking flow error" });
        }
      }

      // Log execution start
      const executionLog = {
        workflowId: activeWorkflow.id,
        phone,
        messageType: messageType as "text" | "button_reply" | "other",
        triggerData: webhookPayload,
        responsesSent: [] as any[],
        status: "SUCCESS" as "SUCCESS" | "ERROR",
        errorMessage: null as string | null,
      };

      try {
        // Process based on message type
        if (messageType === "text") {
          // Check if we're waiting for customer name in booking flow
          const [nameCheckState] = await db
            .select()
            .from(conversationStates)
            .where(and(
              eq(conversationStates.phone, phone),
              eq(conversationStates.workflowId, activeWorkflow.id)
            ))
            .limit(1);
          
          const nameCheckContext = (nameCheckState?.context || {}) as any;
          const nameCheckBookingState = nameCheckContext.bookingState;

          // ── Phase 4A-1: generic text input capture ────────────────────────
          // Runs before the booking-capture handlers so that an input.text node
          // owns the reply. The awaiting node is derived from
          // conversation_states.current_node_id, which is written whenever a
          // node that expects user input is sent.
          const textDefinition = (activeWorkflow.definitionJson || {}) as { nodes?: any[]; edges?: any[] };
          const awaitingNodeId = nameCheckState?.currentNodeId || null;
          const awaitingNode = awaitingNodeId
            ? textDefinition.nodes?.find((n: any) => n.id === awaitingNodeId)
            : undefined;
          const awaitingNodeType = awaitingNode?.data?.type || awaitingNode?.data?.nodeType;

          if (awaitingNodeType === 'input.text' && awaitingNode && nameCheckState) {
            const inputConfig = awaitingNode.data?.config || {};
            const variableName = typeof inputConfig.variableName === 'string'
              ? inputConfig.variableName.trim()
              : '';

            if (!VARIABLE_NAME_RE.test(variableName)) {
              console.error(`[Input.text] Node ${awaitingNodeId} has an invalid variable name "${variableName}" - capture skipped`);
              executionLog.responsesSent.push({
                nodeId: awaitingNodeId,
                nodeType: 'input.text',
                success: false,
                error: 'invalid_variable_name',
              });
              await db.insert(workflowExecutions).values(executionLog);
              return res.status(200).json({ success: true });
            }

            const rawText = (incomingMessage.text?.body || '').trim();
            const minLength = Math.max(0, Number(inputConfig.minLength) || 0);
            const maxLength = Math.min(
              MAX_CAPTURE_LENGTH,
              Math.max(minLength, Number(inputConfig.maxLength) || MAX_CAPTURE_LENGTH)
            );

            if (rawText.length < minLength || rawText.length > maxLength) {
              const invalidMessage = typeof inputConfig.invalidMessage === 'string' && inputConfig.invalidMessage.trim()
                ? inputConfig.invalidMessage.trim()
                : (minLength && maxLength
                    ? `Please enter between ${minLength} and ${maxLength} characters.`
                    : minLength
                      ? `Please enter at least ${minLength} characters.`
                      : `Please enter no more than ${maxLength} characters.`);

              try {
                const activeChannelForInput = await resolveSendChannel(activeWorkflow.userId, inboundChannelId);
                if (activeChannelForInput) {
                  const invalidResponse = await messaging.sendMessage(activeChannelForInput, phone, {
                    kind: "text",
                    body: invalidMessage,
                  });
                  markBotSend(invalidResponse);
                }
              } catch (validationSendError: any) {
                console.error(`[Input.text] Failed to send validation message: ${validationSendError.message}`);
              }

              executionLog.responsesSent.push({
                nodeId: awaitingNodeId,
                nodeType: 'input.text',
                success: false,
                error: 'validation_failed',
              });
              await db.insert(workflowExecutions).values(executionLog);
              return res.status(200).json({ success: true });
            }

            const capturedValue = rawText.slice(0, MAX_CAPTURE_LENGTH);
            const fitted = enforceContextCeiling(nameCheckContext, variableName, capturedValue);
            if (fitted.truncated) {
              console.warn(`[Input.text] Context exceeded ${MAX_CONTEXT_BYTES} bytes; truncated "${variableName}" to ${fitted.value.length} chars`);
            }

            const nextContext: any = { ...nameCheckContext, [variableName]: fitted.value };

            // Mirror the answer under the input node's Display Label too (Display Label → variable rule).
            const labelVariableName = resolveCaptureVariableName(awaitingNode);
            if (labelVariableName && labelVariableName !== variableName) {
              const labelFitted = enforceContextCeiling(nextContext, labelVariableName, fitted.value);
              if (labelFitted.truncated) {
                console.warn(`[Input.text] Context exceeded ${MAX_CONTEXT_BYTES} bytes; truncated "${labelVariableName}" to ${labelFitted.value.length} chars`);
              }
              nextContext[labelVariableName] = labelFitted.value;
            }

            // Advance the cursor before resuming so a flow that ends immediately
            // can never re-capture the next message with this same node.
            const nextNodeId = getNextNodeBySingleEdge(awaitingNode.id, textDefinition.edges);

            await db
              .update(conversationStates)
              .set({
                lastMessageAt: new Date(),
                currentNodeId: nextNodeId,
                context: nextContext,
                updatedAt: new Date(),
              })
              .where(eq(conversationStates.id, nameCheckState.id));

            executionLog.responsesSent.push({
              nodeId: awaitingNodeId,
              nodeType: 'input.text',
              variable: variableName,
              valueLength: fitted.value.length,
              success: true,
            });

            await resumeFlowAfterTextInput(
              phone,
              activeWorkflow,
              { ...nameCheckState, context: nextContext },
              nextContext,
              nextNodeId,
              incomingMessage,
              executionLog,
              inboundChannelId
            );

            if (executionLog.responsesSent.length === 0) {
              executionLog.errorMessage = 'Flow ended after text input with no outbound message.';
            }
            await db.insert(workflowExecutions).values(executionLog);
            return res.status(200).json({ success: true });
          }

          // ── Booking text steps (enter_name / enter_custom1 / enter_custom2) ──
          // Phase 4A-3b-1: delegated to ./workflows/booking-engine. A missing
          // channel keeps the historical silent 200 (no state change).
          if (isBookingTextStep(nameCheckBookingState?.step)) {
            const activeChannelForBooking = await resolveSendChannel(activeWorkflow.userId, inboundChannelId);

            if (!activeChannelForBooking?.whapiChannelToken) {
              console.error(
                `[Booking] No active channel for ${nameCheckBookingState.step} step, user ${activeWorkflow.userId}`
              );
              return res.status(200).json({ success: true });
            }

            const bookingResult = await runBookingStep(
              buildWhatsAppBookingEngine({
                userId: activeWorkflow.userId,
                workflowId: activeWorkflow.id,
                definition: (activeWorkflow.definitionJson || {}) as any,
                customerPhone: phone,
                conversationStateId: nameCheckState.id,
                activeChannel: activeChannelForBooking,
              }),
              { type: "text", text: incomingMessage.text?.body || "" },
              nameCheckContext
            );

            if (bookingResult.handled) {
              return res.status(200).json({ success: true });
            }
          }
          
          // First-message-of-day detection using Asia/Bahrain timezone
          const msgTimestamp = dayjs.unix(incomingMessage.timestamp || Date.now() / 1000);
          const msgTimeInBahrain = msgTimestamp.tz("Asia/Bahrain");
          const dateLocal = msgTimeInBahrain.format("YYYY-MM-DD");
          
          // Try to insert into firstMessageFlags, scoped to this workflow.
          // If successful (no conflict), this is the workflow's first message of
          // the day for this phone, so its entry node may greet.
          let isFirstMessageToday = false;
          try {
            await db.insert(firstMessageFlags).values({
              phone,
              workflowId: activeWorkflow.id,
              dateLocal,
              firstMsgTs: new Date(),
            });
            isFirstMessageToday = true;
            console.log(`First message of day for ${phone} on ${dateLocal} (workflow ${activeWorkflow.id})`);
          } catch (error: any) {
            // Conflict - not first message of day
            if (error.code === '23505' || error.constraint?.includes('first_message_flags_workflow_phone_date_idx')) {
              isFirstMessageToday = false;
              console.log(`Not first message of day for ${phone} on ${dateLocal} (workflow ${activeWorkflow.id})`);
            } else {
              // Re-throw unexpected errors
              throw error;
            }
          }

          if (isFirstMessageToday) {
            // Only the workflow whose webhook token received this message may
            // answer. A channel can be connected to several workflows (each with
            // its own webhook URL), so triggering every active workflow that has
            // an entry node would send the customer several different greetings
            // for one message.
            const triggeringWorkflows = activeWorkflow.entryNodeId ? [activeWorkflow] : [];

            console.log(
              `[First Message of Day] Workflow ${activeWorkflow.id} ` +
                (activeWorkflow.entryNodeId
                  ? `has entry node ${activeWorkflow.entryNodeId}`
                  : "has no entry node - nothing to send")
            );

            // Send the welcome message from the triggering workflow's entry node.
            for (const workflow of triggeringWorkflows) {
              try {
                const definition = workflow.definitionJson as { nodes: any[], edges: any[] };
                const entryNodeId = workflow.entryNodeId;
                
                console.log(`[Workflow ${workflow.id}: ${workflow.name}] Entry node ID: ${entryNodeId}, Total nodes: ${definition.nodes?.length || 0}`);
                
                if (!entryNodeId) {
                  console.log(`[Workflow ${workflow.id}: ${workflow.name}] No entry node configured - skipping`);
                  continue;
                }
                
                const entryNode = definition.nodes?.find((n: any) => n.id === entryNodeId);
                
                if (!entryNode) {
                  console.log(`[Workflow ${workflow.id}: ${workflow.name}] Entry node ${entryNodeId} not found in workflow definition`);
                  continue;
                }
                
                console.log(`[Workflow ${workflow.id}: ${workflow.name}] Found entry node, sending message...`);
                
                try {
                  // Send the entry node's message
                  const response = await sendNodeMessage(phone, entryNode, workflow.userId, workflow.id, nameCheckContext, inboundChannelId);

                  // The handler's `executionLog` insert at the end of the request
                  // is the single record of this run — do not insert a second row
                  // for the same execution here.
                  executionLog.responsesSent.push(response);

                  console.log(`[Workflow ${workflow.id}: ${workflow.name}] Sent welcome message to ${phone} from entry node ${entryNodeId}`);
                  
                  // Fire-and-forget: assign "Chatbot" label since chatbot sent a message
                  (async () => {
                    try {
                      const activeChannelForLabel = await resolveSendChannel(workflow.userId, inboundChannelId);
                      if (activeChannelForLabel?.whapiChannelToken) {
                        const chatId = `${phone}@s.whatsapp.net`;
                        await handleChatLabelAsync(
                          workflow.userId,
                          workflow.id,
                          activeChannelForLabel.whapiChannelToken,
                          chatId,
                          'chatbot'
                        );
                      }
                    } catch (e) {
                      // Ignore label errors silently
                    }
                  })();
                } catch (sendError: any) {
                  const errorMsg = sendError.message || String(sendError);
                  console.error(`[Workflow ${workflow.id}: ${workflow.name}] Failed to send entry node message: ${errorMsg}`);

                  executionLog.errorMessage = `Failed to send welcome message: ${errorMsg}`;
                  executionLog.status = "ERROR";
                }
                
                // Update conversation state for tracking
                const conversationState = await db
                  .select()
                  .from(conversationStates)
                  .where(
                    and(
                      eq(conversationStates.workflowId, workflow.id),
                      eq(conversationStates.phone, phone)
                    )
                  )
                  .limit(1);

                const now = new Date();
                if (conversationState.length) {
                  await db
                    .update(conversationStates)
                    .set({
                      lastMessageAt: now,
                      lastMessageDate: now,
                      currentNodeId: entryNodeId,
                      updatedAt: now,
                    })
                    .where(eq(conversationStates.id, conversationState[0].id));
                } else {
                  await db.insert(conversationStates).values({
                    workflowId: workflow.id,
                    phone,
                    lastMessageAt: now,
                    lastMessageDate: now,
                    currentNodeId: entryNodeId,
                  });
                }
              } catch (workflowError: any) {
                // Isolated error handling - one workflow's failure won't break the others
                const errorMsg = workflowError.message || String(workflowError);
                console.error(`[Workflow ${workflow.id}: ${workflow.name}] Critical error during first message processing: ${errorMsg}`);

                executionLog.errorMessage = `Critical workflow error: ${errorMsg}`;
                executionLog.status = "ERROR";
              }
            }
          } else {
            // Not first message of day - this is an inquiry (customer sending text without chatbot response)
            console.log("Not first message of day, marking as inquiry");
            
            // Fire-and-forget: assign "Inquiry" label since customer is sending unprompted text
            (async () => {
              try {
                const activeChannelForLabel = await resolveSendChannel(activeWorkflow.userId, inboundChannelId);
                if (activeChannelForLabel?.whapiChannelToken) {
                  const chatId = `${phone}@s.whatsapp.net`;
                  await handleChatLabelAsync(
                    activeWorkflow.userId,
                    activeWorkflow.id,
                    activeChannelForLabel.whapiChannelToken,
                    chatId,
                    'inquiry'
                  );
                }
              } catch (e) {
                // Ignore label errors silently
              }
            })();
          }
        } else if (messageType === "button_reply") {
          // Minimal logging for performance
          console.log(`[Button] workflow:${activeWorkflow.id} btn:${buttonId}`);
          
          // CRITICAL: Check if this button reply belongs to THIS workflow
          const quotedId = incomingMessage.context?.quoted_id;
          
          if (quotedId) {
            try {
              const anyOwnership = await db
                .select()
                .from(sentMessages)
                .where(eq(sentMessages.messageId, quotedId))
                .limit(1);
              
              if (anyOwnership && anyOwnership.length > 0) {
                if (anyOwnership[0].workflowId !== activeWorkflow.id) {
                  return res.json({ success: true, message: "Button click belongs to different workflow" });
                }
              }
            } catch (ownershipError: any) {
              // Allow processing for backward compatibility
            }
          }
          
          // Find the node linked to this button_id using workflow edges
          const definition = activeWorkflow.definitionJson as { nodes: any[], edges: any[] };
          
          console.log(`[Button Reply Debug] =============================================`);
          console.log(`[Button Reply Debug] Workflow: ${activeWorkflow.name} (ID: ${activeWorkflow.id})`);
          console.log(`[Button Reply Debug] Button ID received: "${buttonId}"`);
          console.log(`[Button Reply Debug] Raw Button ID: "${rawButtonId}"`);
          console.log(`[Button Reply Debug] Total edges: ${definition.edges?.length || 0}`);
          console.log(`[Button Reply Debug] Total nodes: ${definition.nodes?.length || 0}`);
          
          // Log all edges with their sourceHandles for debugging
          console.log(`[Button Reply Debug] All edges:`, JSON.stringify(definition.edges?.map((e: any) => ({
            source: e.source,
            target: e.target,
            sourceHandle: e.sourceHandle,
            targetHandle: e.targetHandle,
          })), null, 2));
          
          // Find carousel nodes and log their button IDs
          const carouselNodes = definition.nodes?.filter((n: any) => 
            (n.data?.type === 'carousel' || n.data?.nodeType === 'carousel')
          ) || [];
          
          console.log(`[Button Reply Debug] Carousel nodes found: ${carouselNodes.length}`);
          carouselNodes.forEach((node: any, idx: number) => {
            const cards = node.data?.config?.cards || [];
            console.log(`[Button Reply Debug] Carousel ${idx + 1} (${node.id}):`, JSON.stringify({
              nodeId: node.id,
              cards: cards.map((card: any) => ({
                cardId: card.id,
                buttons: (card.buttons || []).map((btn: any) => ({
                  id: btn.id,
                  title: btn.title,
                  type: btn.type,
                }))
              }))
            }, null, 2));
          });
          
          // Phase 4A-2a: button -> edge resolution moved to ./workflows/flowRunner
          // so the sandbox routes simulated clicks exactly like production.
          // Phase 2.5: an AI-owned option is consumed by the AI node (the click
          // becomes the next user turn); other node types keep edge routing.
          const buttonRoute = resolveButtonRoute(definition, buttonId);

          if (buttonRoute) {
            const targetNodeId = buttonRoute.nodeId;
            const targetNode = definition.nodes?.find((n: any) => n.id === targetNodeId);
            
            console.log(`[Button Reply Debug] Route kind: ${buttonRoute.kind}, target node ID: ${targetNodeId}`);
            console.log(`[Button Reply Debug] Target node found: ${!!targetNode}`);
            
            // Extract button title for capture and other features
            let clickedButtonTitle = "";
            if (incomingMessage.reply?.type === "buttons_reply") {
              clickedButtonTitle = incomingMessage.reply.buttons_reply?.title || "";
            } else if (incomingMessage.reply?.type === "list_reply") {
              clickedButtonTitle = incomingMessage.reply.list_reply?.title || "";
            } else if (incomingMessage.button?.text) {
              clickedButtonTitle = incomingMessage.button.text;
            }
            // Phase 2.5: the config title is the reliable source for an AI option.
            if (!clickedButtonTitle && buttonRoute.kind === 'ai') {
              clickedButtonTitle = buttonRoute.title;
            }
            
            if (targetNode) {
              // Phase 4A-2a: the execution loop moved to ./workflows/flowRunner.
              // Booking nodes are still handled inline below (handleBookingNode).
              let currentNodeId = targetNodeId;
              
              // Get or create conversation state once
              let conversationState = await db
                .select()
                .from(conversationStates)
                .where(
                  and(
                    eq(conversationStates.workflowId, activeWorkflow.id),
                    eq(conversationStates.phone, phone)
                  )
                )
                .limit(1);
              
              if (!conversationState || conversationState.length === 0) {
                const now = new Date();
                await db.insert(conversationStates).values({
                  workflowId: activeWorkflow.id,
                  phone,
                  lastMessageAt: now,
                  lastMessageDate: now,
                  currentNodeId: currentNodeId,
                  context: {},
                });
                
                conversationState = await db
                  .select()
                  .from(conversationStates)
                  .where(
                    and(
                      eq(conversationStates.workflowId, activeWorkflow.id),
                      eq(conversationStates.phone, phone)
                    )
                  )
                  .limit(1);
              }
              
              let state = conversationState[0];
              
              // DATA CAPTURE: Track button clicks and mirror configured Capture
              // Settings selections into workflow variables so later message
              // nodes can resolve {{name}} (e.g. Review Booking).
              let stateContext = (state.context || {}) as any;
              const appliedCapture = applyButtonCapture(stateContext, definition, buttonRoute, buttonId, {
                title: clickedButtonTitle || undefined,
              });
              const legacyCaptureActive = appliedCapture.recordedClick;
              console.log(`[Data Capture] Context check - captureActive: ${stateContext.captureActive}, clickedButtonTitle: ${clickedButtonTitle}`);
              console.log(`[Data Capture] Full context:`, JSON.stringify(stateContext));
              if (appliedCapture.variableName || appliedCapture.recordedClick) {
                stateContext = appliedCapture.context;
                const capturedClicks = stateContext.capturedClicks || [];
                state = { ...state, context: stateContext };

                if (legacyCaptureActive) {
                  console.log(`[Data Capture] Recorded click: "${appliedCapture.title}" (total: ${capturedClicks.length})`);
                }

                // If save action, save the captured data and clear capture state
                if (legacyCaptureActive && appliedCapture.saveAction && stateContext.captureSequenceName) {
                  console.log(`[Data Capture] Save action detected - saving ${capturedClicks.length} clicks for sequence "${stateContext.captureSequenceName}"`);
                  
                  try {
                    // Check/create capture sequence for this workflow
                    let existingSequence = await db
                      .select()
                      .from(schema.captureSequences)
                      .where(
                        and(
                          eq(schema.captureSequences.workflowId, activeWorkflow.id),
                          eq(schema.captureSequences.sequenceName, stateContext.captureSequenceName)
                        )
                      )
                      .limit(1);
                    
                    let sequenceId: number;
                    if (existingSequence.length === 0) {
                      // Create new sequence
                      const [newSeq] = await db
                        .insert(schema.captureSequences)
                        .values({
                          userId: activeWorkflow.userId,
                          workflowId: activeWorkflow.id,
                          sequenceName: stateContext.captureSequenceName,
                          startNodeId: stateContext.captureStartNodeId || '',
                          endNodeId: currentNodeId || '',
                        })
                        .returning({ id: schema.captureSequences.id });
                      sequenceId = newSeq.id;
                      console.log(`[Data Capture] Created new sequence ID: ${sequenceId}`);
                    } else {
                      sequenceId = existingSequence[0].id;
                    }
                    
                    // Check if entry already exists for this phone + sequence (upsert logic)
                    const existingEntry = await db
                      .select()
                      .from(schema.capturedData)
                      .where(
                        and(
                          eq(schema.capturedData.sequenceId, sequenceId),
                          eq(schema.capturedData.phone, phone)
                        )
                      )
                      .limit(1);
                    
                    if (existingEntry.length > 0) {
                      // Update existing entry
                      await db
                        .update(schema.capturedData)
                        .set({
                          clicksJson: capturedClicks,
                          savedAt: new Date(),
                        })
                        .where(eq(schema.capturedData.id, existingEntry[0].id));
                      console.log(`[Data Capture] Updated existing entry for phone ${phone} in sequence ${sequenceId}`);
                    } else {
                      // Create new entry
                      await db.insert(schema.capturedData).values({
                        sequenceId: sequenceId,
                        userId: activeWorkflow.userId,
                        phone: phone,
                        clicksJson: capturedClicks,
                        workflowName: activeWorkflow.name,
                        sequenceName: stateContext.captureSequenceName,
                      });
                      console.log(`[Data Capture] Created new entry for phone ${phone}`);
                    }
                  } catch (captureError: any) {
                    console.error(`[Data Capture] Error saving captured data: ${captureError.message}`);
                  }
                  
                  // Clear capture state - keep other context variables intact
                  delete stateContext.captureActive;
                  delete stateContext.captureSequenceName;
                  delete stateContext.capturedClicks;
                  delete stateContext.captureStartNodeId;
                  stateContext.captureCompleted = true; // Flag for post-loop reset
                  state = { ...state, context: stateContext };
                  console.log(`[Data Capture] Capture state cleared after save, marked for reset after workflow completes`);
                }
                
                // Update conversation state with capture data (only if not save action)
                await db
                  .update(conversationStates)
                  .set({
                    context: stateContext,
                    updatedAt: new Date(),
                  })
                  .where(eq(conversationStates.id, state.id));
              }
              
              // Execute the flow until it needs user input, ends, or fails.
              // Phase 4A-2a: control flow lives in ./workflows/flowRunner; every
              // side effect is supplied through liveHost below.
              //
              // Booking nodes are NOT part of the runner. They are delegated
              // through handleBookingNode(), which returns the next node id (or
              // null when the flow is waiting on the user / has ended).
              //
              // Phase 4A-3b-1: the state machine lives in
              // ./workflows/booking-engine; this function supplies the WhatsApp
              // side effects. `previousCursor` is the conversation cursor loaded
              // at webhook start — exactly what the inline code compared against
              // `state.currentNodeId`.
              const handleBookingNode = async (
                currentNode: any,
                currentNodeId: string,
                ctx: any
              ): Promise<{ nextNodeId: string | null; context: any } | null> => {
                const activeChannel = await resolveSendChannel(activeWorkflow.userId, inboundChannelId);

                return runBookingNode(
                  buildWhatsAppBookingEngine({
                    userId: activeWorkflow.userId,
                    workflowId: activeWorkflow.id,
                    definition: definition as any,
                    customerPhone: phone,
                    conversationStateId: state.id,
                    activeChannel,
                    onLog: (entry) => executionLog.responsesSent.push(entry),
                  }),
                  currentNode,
                  currentNodeId,
                  ctx,
                  state.currentNodeId ?? null
                );
              };

              const liveHost: FlowHost = {
                errorPolicy: 'throw',
                maxSteps: FLOW_STEP_LIMITS.live,

                // AI Agent nodes are plan-gated: a revoked tenant's workflow
                // stops here with AI_STUDIO_REQUIRED_MESSAGE instead of calling
                // the model (throw policy still fails cleanly via the runner).
                checkAiStudioAccess: async () => resolveAiStudioAccess(activeWorkflow.userId),

                sendMessage: async (node, nodeId) => {
                  const response = await sendNodeMessage(phone, node, activeWorkflow.userId, activeWorkflow.id, state.context, inboundChannelId);
                  executionLog.responsesSent.push(response);
                  return { ok: true, payload: response };
                },

                runHttp: async (node, nodeId, ctx) => {
                  const httpResult = await executeHttpNode(
                    node,
                    { ...state, context: ctx } as any,
                    incomingMessage,
                    { phone, userId: activeWorkflow.userId }
                  );

                  executionLog.responsesSent.push({
                    nodeId,
                    nodeType: 'action.http_request',
                    success: httpResult.success,
                    handle: httpResult.nextHandle,
                    result: httpResult.result,
                  });

                  return {
                    ok: httpResult.success,
                    nextHandle: httpResult.nextHandle,
                    context: httpResult.stateUpdate,
                  };
                },

                runGoogleSheets: async (node, nodeId, ctx) => {
                  const sheetsResult = await executeGoogleSheetsWorkflowNode(
                    node,
                    { ...state, context: ctx } as any,
                    incomingMessage,
                    { phone, userId: activeWorkflow.userId }
                  );

                  executionLog.responsesSent.push({
                    nodeId,
                    nodeType: 'action.google_sheets',
                    success: sheetsResult.success,
                    handle: sheetsResult.nextHandle,
                    result: sheetsResult.result,
                  });

                  return {
                    ok: sheetsResult.success,
                    nextHandle: sheetsResult.nextHandle,
                    context: sheetsResult.stateUpdate,
                  };
                },

                runAi: async (node, nodeId, ctx, userMessage) => {
                  // Phase 2.5: an AI-owned button/list click resumes at THIS node,
                  // so the picked option is the visitor's turn. WhatsApp puts the
                  // label in reply.*.title, not text.body, so synthesize it.
                  const aiIncoming = userMessage
                    ? { ...incomingMessage, text: { body: userMessage } }
                    : incomingMessage;

                  const aiResult = await executeAiAgentWorkflowNode(
                    node,
                    { ...state, context: ctx } as any,
                    aiIncoming,
                    { phone, userId: activeWorkflow.userId },
                    { channel: 'whatsapp', workflowId: activeWorkflow.id, businessName: activeWorkflow.name }
                  );

                  executionLog.responsesSent.push({
                    nodeId,
                    nodeType: 'action.ai_agent',
                    success: aiResult.success,
                    handle: aiResult.nextHandle,
                    result: {
                      provider: aiResult.result.provider,
                      model: aiResult.result.model,
                      finishReason: aiResult.result.finishReason,
                      usage: aiResult.result.usage,
                      latencyMs: aiResult.result.latencyMs,
                      error: aiResult.result.error,
                    },
                  });

                  // Phase 4b: persist the AI turn trace for the Webhook Logs page.
                  // (If a flow runs several AI nodes, the last turn wins.)
                  executionLog.triggerData.aiTrace = aiResult.aiTrace;

                  // Phase 2: `send_buttons` → direct WhatsApp interactive button
                  // message (not store-in-context). Handover / success / error keep
                  // Phase 1 behaviour (the executor already writes the context).
                  if (aiResult.nextHandle === 'buttons') {
                    const selectedButtons = (aiResult.result.buttons || []).slice(0, 3);
                    const buttonText = aiResult.result.buttonText || 'Please choose an option:';
                    if (selectedButtons.length > 0) {
                      try {
                        const response = await sendAiButtonMessage(
                          phone,
                          buttonText,
                          selectedButtons,
                          activeWorkflow.userId,
                          activeWorkflow.id,
                          inboundChannelId
                        );
                        executionLog.responsesSent.push({
                          nodeId,
                          nodeType: 'action.ai_agent',
                          success: true,
                          handle: 'buttons',
                          messageType: 'ai_buttons',
                          result: response,
                        });
                      } catch (sendError: any) {
                        console.error(`[AI Buttons] Failed to send buttons for node ${nodeId}: ${sendError.message}`);
                        executionLog.responsesSent.push({
                          nodeId,
                          nodeType: 'action.ai_agent',
                          success: false,
                          handle: 'buttons',
                          error: sendError.message,
                        });
                      }
                    }
                  }

                  // Phase 2.5: `send_list` → WhatsApp interactive list message.
                  if (aiResult.nextHandle === 'list') {
                    const rows = (aiResult.result.listRows || []).slice(0, 10);
                    const listTitle = aiResult.result.listTitle || 'Please choose:';
                    if (rows.length > 0) {
                      try {
                        const response = await sendAiListMessage(
                          phone,
                          listTitle,
                          rows,
                          activeWorkflow.userId,
                          activeWorkflow.id,
                          inboundChannelId
                        );
                        executionLog.responsesSent.push({
                          nodeId,
                          nodeType: 'action.ai_agent',
                          success: true,
                          handle: 'list',
                          messageType: 'ai_list',
                          result: response,
                        });
                      } catch (sendError: any) {
                        console.error(`[AI List] Failed to send list for node ${nodeId}: ${sendError.message}`);
                        executionLog.responsesSent.push({
                          nodeId,
                          nodeType: 'action.ai_agent',
                          success: false,
                          handle: 'list',
                          error: sendError.message,
                        });
                      }
                    }
                  }

                  return {
                    ok: aiResult.success,
                    nextHandle: aiResult.nextHandle,
                    context: aiResult.stateUpdate,
                  };
                },

                runHandover: async (node, nodeId, ctx) => {
                  const config = node?.data?.config || {};
                  const channelId = Number(config.channelId);
                  if (!Number.isInteger(channelId) || channelId <= 0) {
                    return {
                      ok: false,
                      nextHandle: 'error',
                      context: ctx,
                      detail: { reason: 'no_channel_selected' },
                    };
                  }
                  const channel = await storage.getChannel(channelId);
                  if (!channel || channel.userId !== activeWorkflow.userId) {
                    return {
                      ok: false,
                      nextHandle: 'error',
                      context: ctx,
                      detail: { reason: 'invalid_channel' },
                    };
                  }

                  try {
                    const result = await applyHandover(activeWorkflow.userId, channel.id, phone, {
                      labelId: config.labelId,
                      agentId: config.agentId,
                      departmentId: config.departmentId,
                      branchId: config.branchId,
                      resolved: config.resolved,
                    });
                    executionLog.responsesSent.push({
                      nodeId,
                      nodeType: 'action.handover',
                      success: true,
                      result,
                    });
                    return {
                      ok: true,
                      nextHandle: 'success',
                      context: ctx,
                      detail: { result },
                    };
                  } catch (error: any) {
                    return {
                      ok: false,
                      nextHandle: 'error',
                      context: ctx,
                      detail: { reason: error?.message || 'handover_failed' },
                    };
                  }
                },

                persist: async (ctx, cursor, mode) => {
                  state = { ...state, context: ctx };
                  if (mode === 'none') return;

                  if (mode === 'context') {
                    await db
                      .update(conversationStates)
                      .set({ context: ctx, updatedAt: new Date() })
                      .where(eq(conversationStates.id, state.id));
                    return;
                  }

                  await db
                    .update(conversationStates)
                    .set({
                      lastMessageAt: new Date(),
                      currentNodeId: cursor,
                      context: ctx,
                      updatedAt: new Date(),
                    })
                    .where(eq(conversationStates.id, state.id));
                },

                afterNodeSent: async (node, nodeId, ctx) => {
                  // DATA CAPTURE: does this node start a capture sequence?
                  const nodeConfig = node.data?.config || {};
                  if (nodeConfig.isCaptureStart && nodeConfig.captureSequenceName) {
                    return {
                      ...(ctx as any),
                      captureActive: true,
                      captureSequenceName: nodeConfig.captureSequenceName,
                      captureStartNodeId: nodeId,
                      capturedClicks: [],
                    };
                  }
                  return ctx;
                },

                handleBookingNode,

                recordTrace: (entry) => {
                  // condition / setVariable entries are mirrored into the execution
                  // log; messages and HTTP pushes happen inside the host methods.
                  if (entry.nodeType === 'condition') {
                    executionLog.responsesSent.push({
                      nodeId: entry.nodeId,
                      nodeType: 'condition',
                      result: (entry.detail as any)?.result,
                      handle: entry.handle,
                      success: true,
                    });
                  } else if (entry.nodeType === 'setVariable') {
                    executionLog.responsesSent.push({
                      nodeId: entry.nodeId,
                      nodeType: 'setVariable',
                      variable: (entry.detail as any)?.variable,
                      success: true,
                    });
                  }
                },
              };

              const flowResult = await runFlow({
                definition,
                startNodeId: targetNodeId,
                context: (state.context || {}) as any,
                host: liveHost,
                userMessage: buttonRoute.kind === 'ai' ? buttonRoute.title : undefined,
              });

              state = { ...state, context: flowResult.context };
              
              console.log(`[Button Reply Debug] While loop finished. Total responses sent: ${executionLog.responsesSent.length}`);
              
              // POST-LOOP: If capture was completed, reset conversation for next run
              const finalContext = (state.context || {}) as any;
              if (finalContext.captureCompleted) {
                console.log(`[Data Capture] Workflow completed, resetting conversation state for next run`);
                await db
                  .update(conversationStates)
                  .set({
                    currentNodeId: null,
                    context: {},
                    updatedAt: new Date(),
                  })
                  .where(eq(conversationStates.id, state.id));
              }
            } else {
              console.log(`[Button Reply Debug] Target node not found in workflow definition`);
            }
          } else {
            // No target edge found - this button doesn't belong to this workflow
            // Exit early without creating execution log to reduce DB writes for non-owning workflows
            console.log(`[Button Reply Debug] No target edge found for button_id: ${buttonId} - skipping workflow ${activeWorkflow.id}`);
            return res.json({ success: true, message: "Button not handled by this workflow" });
          }
        }

        // Log successful execution - add reason if no responses sent
        if (executionLog.responsesSent.length === 0 && !executionLog.errorMessage) {
          console.log(`[Webhook] No responses sent - adding reason to log`);
          executionLog.errorMessage = `No messages sent. Possible reasons: No target node found, node is not a message node, or button triggers native WhatsApp action (call/URL button).`;
        }
        
        await db.insert(workflowExecutions).values(executionLog);

        res.json({ success: true });
      } catch (processingError: any) {
        // Log failed execution
        executionLog.status = "ERROR";
        executionLog.errorMessage = processingError.message;
        await db.insert(workflowExecutions).values(executionLog);
        throw processingError;
      }
    } catch (error: any) {
      console.error("Webhook error:", error);
      res.status(500).json({ error: "Webhook processing failed", message: error.message });
    }
  });

  // Bulk message status webhook (for delivery, read, failed, reply tracking)
  app.post("/webhooks/bulk/:userId/:bulkWebhookToken", async (req: Request, res: Response) => {
    try {
      const { userId, bulkWebhookToken } = req.params;
      const webhookPayload = req.body;

      // A suspended (or banned) account must not process inbound replies, run
      // workflow fallbacks or log activity. Ack so the gateway does not retry.
      if (await isTenantBlocked(parseInt(userId))) {
        console.log(`[BULK WEBHOOK] Ignored for user ${userId}: the account is suspended.`);
        return res.json({ success: true, ignored: "account_suspended" });
      }

      console.log(`\n${"=".repeat(80)}`);
      console.log(`[BULK WEBHOOK] Received for user ${userId} at ${new Date().toISOString()}`);
      console.log(`[BULK WEBHOOK] Token: ${bulkWebhookToken.substring(0, 8)}...`);
      console.log(`[BULK WEBHOOK] Event type: ${webhookPayload.event?.type || 'unknown'}`);
      
      // Log message details if present
      const bulkMsg = webhookPayload.messages?.[0];
      if (bulkMsg) {
        console.log(`[BULK WEBHOOK] Message type: ${bulkMsg.type}`);
        console.log(`[BULK WEBHOOK] Reply type: ${bulkMsg.reply?.type || 'none'}`);
        console.log(`[BULK WEBHOOK] From: ${bulkMsg.from}`);
        console.log(`[BULK WEBHOOK] Has context.quoted_id: ${!!bulkMsg.context?.quoted_id}`);
        if (bulkMsg.reply?.type === 'buttons_reply') {
          console.log(`[BULK WEBHOOK] *** CAROUSEL/BUTTON CLICK DETECTED! ***`);
          console.log(`[BULK WEBHOOK] Button ID: ${bulkMsg.reply.buttons_reply?.id}`);
          console.log(`[BULK WEBHOOK] Button title: ${bulkMsg.reply.buttons_reply?.title}`);
        }
        if (bulkMsg.reply?.type === 'list_reply') {
          console.log(`[BULK WEBHOOK] *** LIST CLICK DETECTED! ***`);
          console.log(`[BULK WEBHOOK] List ID: ${bulkMsg.reply.list_reply?.id}`);
          console.log(`[BULK WEBHOOK] List title: ${bulkMsg.reply.list_reply?.title}`);
        }
      }
      
      console.log(`[BULK WEBHOOK] Full payload:`, JSON.stringify(webhookPayload, null, 2));
      console.log(`${"=".repeat(80)}\n`);

      // Validate user and bulk webhook token
      const user = await db
        .select()
        .from(users)
        .where(
          and(
            eq(users.id, parseInt(userId)),
            eq(users.bulkWebhookToken, bulkWebhookToken)
          )
        )
        .limit(1);

      if (!user || user.length === 0) {
        // FALLBACK: Check if this is actually a workflow webhook token
        // This can happen if WHAPI routes carousel button replies to the bulk endpoint
        console.log("[Bulk Webhook] Token doesn't match bulkWebhookToken, checking if it's a workflow token...");
        
        const workflowWithToken = await db
          .select()
          .from(workflows)
          .where(
            and(
              eq(workflows.userId, parseInt(userId)),
              eq(workflows.webhookToken, bulkWebhookToken)
            )
          )
          .limit(1);
        
        if (workflowWithToken && workflowWithToken.length > 0) {
          console.log(`[Bulk Webhook] Found workflow ${workflowWithToken[0].id} with this token - redirecting to workflow handler`);
          
          // Check if this has a button/list reply that should be processed by workflow
          const messageEvent = webhookPayload.messages?.[0];
          if (messageEvent && (messageEvent.reply?.type === 'buttons_reply' || messageEvent.reply?.type === 'list_reply')) {
            console.log(`[Bulk Webhook] Processing button/list reply through workflow logic`);
            
            // Manually invoke the workflow webhook logic inline
            // This handles carousel button clicks that were routed to bulk webhook
            const workflowRecord = workflowWithToken[0];
            
            if (!workflowRecord.isActive) {
              console.log(`[Bulk Webhook] Workflow ${workflowRecord.id} is inactive`);
              return res.json({ success: true, message: "Workflow is inactive" });
            }
            
            const incomingMessage = messageEvent;
            const chatId = incomingMessage.chat_id || "";
            const phone = chatId.split('@')[0];
            
            // Check for group chat
            if (chatId.endsWith('@g.us')) {
              console.log(`[Bulk Webhook] Ignoring group message from chat_id: ${chatId}`);
              return res.json({ success: true, message: "Group messages ignored" });
            }
            
            // Extract button ID
            let rawButtonId = "";
            if (incomingMessage.reply?.type === "buttons_reply") {
              rawButtonId = incomingMessage.reply.buttons_reply?.id || "";
            } else if (incomingMessage.reply?.type === "list_reply") {
              rawButtonId = incomingMessage.reply.list_reply?.id || "";
            }
            
            const buttonId = rawButtonId.includes(':') ? rawButtonId.split(':').pop() || "" : rawButtonId;
            console.log(`[Bulk Webhook] Processing button click: rawId="${rawButtonId}", extracted="${buttonId}"`);
            
            // Parse workflow definition
            let definition: any = {};
            try {
              const defJson = workflowRecord.definitionJson;
              definition = typeof defJson === 'string' 
                ? JSON.parse(defJson) 
                : defJson || {};
            } catch (e) {
              console.error("[Bulk Webhook] Failed to parse workflow definition:", e);
              return res.status(500).json({ error: "Invalid workflow definition" });
            }
            
            // Get channel for sending
            const userChannels = await db
              .select()
              .from(schema.channels)
              .where(
                and(
                  eq(schema.channels.userId, workflowRecord.userId),
                  eq(schema.channels.status, "ACTIVE")
                )
              )
              .limit(1);
            
            const channel = userChannels[0];
            
            if (!channel) {
              console.error("[Bulk Webhook] No active channel found for user");
              return res.status(400).json({ error: "No active channel" });
            }

            const bulkInactiveReason = inboundChannelInactiveReason(channel);
            if (bulkInactiveReason) {
              console.log(
                `[Inbox] Skipped message for inactive channel ${channel.id} (${bulkInactiveReason}).`
              );
              return res.json({ success: true, ignored: "inactive_channel" });
            }
            
            // Find target edge for button click (same logic as workflow webhook)
            let targetEdge: any = null;
            
            // Try exact sourceHandle match
            targetEdge = definition.edges?.find((e: any) => e.sourceHandle === buttonId);
            
            if (!targetEdge) {
              console.log(`[Bulk Webhook] No exact sourceHandle match, trying fallbacks...`);
              
              // Find all interactive nodes
              const interactiveNodes = definition.nodes?.filter((n: any) => {
                const nodeType = n.data?.type || n.data?.nodeType;
                return ['carousel', 'quickReply', 'quickReplyImage', 'quickReplyVideo', 'listMessage', 'buttons'].includes(nodeType);
              }) || [];
              
              for (const node of interactiveNodes) {
                const nodeType = node.data?.type || node.data?.nodeType;
                const config = node.data?.config || {};
                let hasMatchingButton = false;
                
                // Check carousel cards
                if (nodeType === 'carousel') {
                  const cards = config.cards || [];
                  for (const card of cards) {
                    if ((card.buttons || []).some((btn: any) => btn.id === buttonId)) {
                      hasMatchingButton = true;
                      break;
                    }
                  }
                }
                
                // Check buttons
                if (['quickReply', 'quickReplyImage', 'quickReplyVideo', 'buttons'].includes(nodeType)) {
                  if ((config.buttons || []).some((btn: any) => btn.id === buttonId)) {
                    hasMatchingButton = true;
                  }
                }
                
                // Check list message
                if (nodeType === 'listMessage') {
                  const sections = config.sections || [];
                  for (const section of sections) {
                    if ((section.rows || []).some((row: any) => row.id === buttonId)) {
                      hasMatchingButton = true;
                      break;
                    }
                  }
                }
                
                if (hasMatchingButton) {
                  const nodeEdges = definition.edges?.filter((e: any) => e.source === node.id) || [];
                  targetEdge = nodeEdges.find((e: any) => e.sourceHandle === buttonId) || nodeEdges[0];
                  if (targetEdge) {
                    console.log(`[Bulk Webhook] Found edge from ${nodeType} node: ${JSON.stringify(targetEdge)}`);
                    break;
                  }
                }
              }
            }
            
            if (!targetEdge) {
              console.log(`[Bulk Webhook] No target edge found for button "${buttonId}"`);
              return res.json({ success: true, message: "No target edge found" });
            }
            
            // Find and execute target node
            const targetNode = definition.nodes?.find((n: any) => n.id === targetEdge.target);
            if (!targetNode) {
              console.log(`[Bulk Webhook] Target node not found: ${targetEdge.target}`);
              return res.json({ success: true, message: "Target node not found" });
            }
            
            const nodeType = targetNode.data?.type || targetNode.data?.nodeType;
            const config = targetNode.data?.config || {};
            
            console.log(`[Bulk Webhook] Sending ${nodeType} message to ${phone}`);
            
            // Send the message using WHAPI
            const result = await messaging.sendMessage(channel, phone, { kind: "node", nodeType, config });
            markBotSend(result);
            
            if (result.success) {
              console.log(`[Bulk Webhook] Successfully sent ${nodeType} to ${phone}`);
              
              // Fire-and-forget: assign "Chatbot" label since chatbot sent a message
              if (channel?.whapiChannelToken) {
                const channelTokenForLabel = channel.whapiChannelToken;
                (async () => {
                  try {
                    const chatId = `${phone}@s.whatsapp.net`;
                    await handleChatLabelAsync(
                      workflowRecord.userId,
                      workflowRecord.id,
                      channelTokenForLabel,
                      chatId,
                      'chatbot'
                    );
                  } catch (e) {
                    // Ignore label errors silently
                  }
                })();
              }
              
              // Track sent message for ownership
              if (result.messageId) {
                try {
                  await db.insert(sentMessages).values({
                    workflowId: workflowRecord.id,
                    messageId: result.messageId,
                    phone,
                    messageType: nodeType,
                  });
                } catch (e) {
                  console.warn("[Bulk Webhook] Failed to track sent message:", e);
                }
              }
              
              // Log workflow execution
              await db.insert(workflowExecutions).values({
                workflowId: workflowRecord.id,
                phone,
                messageType: "button_reply",
                triggerData: webhookPayload,
                responsesSent: [{ nodeId: targetNode.id, nodeType, success: true }],
                status: "SUCCESS",
              });
            } else {
              console.error(`[Bulk Webhook] Failed to send ${nodeType}:`, result.error);
            }
            
            return res.json({ success: true, message: "Button reply processed via workflow" });
          }
        }
        
        console.error("[Bulk Webhook] Invalid webhook token");
        return res.status(401).json({ error: "Invalid webhook token" });
      }

      // Extract event data from WHAPI webhook payload
      // WHAPI sends TWO types of webhooks:
      // 1. Status updates: { statuses: [{ id, status, code, timestamp }] }
      // 2. Message events (replies): { messages: [{ id, type, reply, ... }] }
      const statusEvent = webhookPayload.statuses?.[0];
      const messageEvent = webhookPayload.messages?.[0];
      const incomingEvent = statusEvent || messageEvent;
      
      if (!incomingEvent) {
        return res.json({ success: true, message: "No event to process" });
      }

      // Extract message_id (could be in different formats)
      const providerMessageId = incomingEvent.id || incomingEvent.message_id;
      
      if (!providerMessageId) {
        console.log("[Bulk Webhook] No message_id found in payload");
        return res.json({ success: true, message: "No message_id in payload" });
      }

      const eventType = statusEvent ? 'status' : 'message';
      console.log(`[Bulk Webhook] Processing ${eventType} event for message_id: ${providerMessageId}`);

      // For reply messages, use context.quoted_id to find the original message
      // because the webhook ID is for the REPLY message, not the original we sent
      let lookupMessageId = providerMessageId;
      if (messageEvent && messageEvent.context?.quoted_id) {
        lookupMessageId = messageEvent.context.quoted_id;
        console.log(`[Bulk Webhook] Using quoted_id for reply lookup: ${lookupMessageId} (reply message was: ${providerMessageId})`);
      }

      // Find the message by providerMessageId (or quoted_id for replies)
      const existingMessages = await db
        .select()
        .from(messages)
        .where(eq(messages.providerMessageId, lookupMessageId))
        .limit(1);

      if (!existingMessages || existingMessages.length === 0) {
        console.log(`[Bulk Webhook] Message not found for provider_message_id: ${lookupMessageId}`);
        if (messageEvent && !messageEvent.context?.quoted_id) {
          console.log(`[Bulk Webhook] Warning: Reply message received without context.quoted_id`);
        }
        return res.json({ success: true, message: "Message not found (might be from workflow)" });
      }

      const message = existingMessages[0];
      const jobId = message.jobId;

      // Get the job to extract the numeric user ID (safer than parsing URL param)
      const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      const numericUserId = job?.userId || parseInt(userId);

      // Log webhook event received (wrapped in try-catch to prevent logging failures from breaking webhook)
      try {
        await storage.createBulkLog({
          userId: numericUserId,
          jobId,
          level: 'info',
          category: 'webhook',
          message: `Webhook received: ${eventType} event for message ${lookupMessageId}`,
          meta: { providerMessageId, lookupMessageId, eventType },
        });
      } catch (logError) {
        console.warn("[Bulk Webhook] Failed to create webhook log:", logError);
      }

      // Determine event type and update message accordingly
      let updateData: any = { updatedAt: new Date() };
      let newStatus: string | null = null;

      // Handle status updates (delivery, read, failed)
      // Status events come from webhookPayload.statuses[0] with { id, status, code, timestamp }
      if (statusEvent) {
        const status = statusEvent.status?.toLowerCase();
        const timestamp = statusEvent.timestamp ? parseInt(statusEvent.timestamp) * 1000 : Date.now();
        
        if (status === 'delivered') {
          updateData.status = 'DELIVERED';
          updateData.deliveredAt = new Date(timestamp);
          newStatus = 'DELIVERED';
          console.log(`[Bulk Webhook] Message ${providerMessageId} delivered`);
          try {
            await storage.createBulkLog({
              userId: numericUserId,
              jobId,
              level: 'info',
              category: 'status',
              message: `Message delivered: ${lookupMessageId}`,
              meta: { providerMessageId, status: 'DELIVERED' },
            });
          } catch (logError) {
            console.warn("[Bulk Webhook] Failed to log delivery:", logError);
          }
        } else if (status === 'read') {
          updateData.status = 'READ';
          updateData.readAt = new Date(timestamp);
          newStatus = 'READ';
          console.log(`[Bulk Webhook] Message ${providerMessageId} read`);
          try {
            await storage.createBulkLog({
              userId: numericUserId,
              jobId,
              level: 'info',
              category: 'status',
              message: `Message read: ${lookupMessageId}`,
              meta: { providerMessageId, status: 'READ' },
            });
          } catch (logError) {
            console.warn("[Bulk Webhook] Failed to log read status:", logError);
          }
        } else if (status === 'failed' || status === 'error') {
          updateData.status = 'FAILED';
          updateData.error = statusEvent.error || 'Delivery failed';
          newStatus = 'FAILED';
          console.log(`[Bulk Webhook] Message ${providerMessageId} failed`);
          try {
            await storage.createBulkLog({
              userId: numericUserId,
              jobId,
              level: 'error',
              category: 'status',
              message: `Message failed: ${lookupMessageId}`,
              meta: { providerMessageId, status: 'FAILED', error: updateData.error },
            });
          } catch (logError) {
            console.warn("[Bulk Webhook] Failed to log failure:", logError);
          }
        }
      }
      // Handle reply events (text, buttons_reply, list_reply)
      // Message events come from webhookPayload.messages[0] with { id, type, reply, ... }
      else if (messageEvent && (messageEvent.type === 'reply' || messageEvent.text || messageEvent.reply)) {
        updateData.status = 'REPLIED';
        updateData.repliedAt = new Date(messageEvent.timestamp * 1000 || Date.now());
        newStatus = 'REPLIED';

        // Determine reply type and extract content
        if (messageEvent.reply?.type === 'buttons_reply') {
          const buttonReply = messageEvent.reply.buttons_reply;
          updateData.lastReplyType = 'buttons_reply';
          updateData.lastReply = buttonReply?.title || buttonReply?.id || 'Button clicked';
          updateData.lastReplyPayload = messageEvent;
          console.log(`[Bulk Webhook] Button reply: ${updateData.lastReply}`);
          try {
            await storage.createBulkLog({
              userId: numericUserId,
              jobId,
              level: 'info',
              category: 'reply',
              message: `Button reply received: "${updateData.lastReply}" for message ${lookupMessageId}`,
              meta: { providerMessageId, replyType: 'buttons_reply', replyTitle: updateData.lastReply },
            });
          } catch (logError) {
            console.warn("[Bulk Webhook] Failed to log button reply:", logError);
          }
        } else if (messageEvent.reply?.type === 'list_reply') {
          const listReply = messageEvent.reply.list_reply;
          updateData.lastReplyType = 'list_reply';
          updateData.lastReply = listReply?.title || listReply?.id || 'List item selected';
          updateData.lastReplyPayload = messageEvent;
          console.log(`[Bulk Webhook] List reply: ${updateData.lastReply}`);
          try {
            await storage.createBulkLog({
              userId: numericUserId,
              jobId,
              level: 'info',
              category: 'reply',
              message: `List reply received: "${updateData.lastReply}" for message ${lookupMessageId}`,
              meta: { providerMessageId, replyType: 'list_reply', replyTitle: updateData.lastReply },
            });
          } catch (logError) {
            console.warn("[Bulk Webhook] Failed to log list reply:", logError);
          }
        } else if (messageEvent.text?.body) {
          updateData.lastReplyType = 'text';
          updateData.lastReply = messageEvent.text.body;
          updateData.lastReplyPayload = messageEvent;
          console.log(`[Bulk Webhook] Text reply: ${updateData.lastReply}`);
          try {
            await storage.createBulkLog({
              userId: numericUserId,
              jobId,
              level: 'info',
              category: 'reply',
              message: `Text reply received for message ${lookupMessageId}`,
              meta: { providerMessageId, replyType: 'text', replyText: updateData.lastReply.substring(0, 100) },
            });
          } catch (logError) {
            console.warn("[Bulk Webhook] Failed to log text reply:", logError);
          }
        } else {
          updateData.lastReplyType = 'other';
          updateData.lastReply = 'Reply received';
          updateData.lastReplyPayload = messageEvent;
          try {
            await storage.createBulkLog({
              userId: numericUserId,
              jobId,
              level: 'info',
              category: 'reply',
              message: `Other reply received for message ${lookupMessageId}`,
              meta: { providerMessageId, replyType: 'other' },
            });
          } catch (logError) {
            console.warn("[Bulk Webhook] Failed to log other reply:", logError);
          }
        }

        // ============================================================================
        // SUBSCRIBER TRACKING: Check if button/list title matches subscribe/unsubscribe keywords
        // ============================================================================
        if ((messageEvent.reply?.type === 'buttons_reply' || messageEvent.reply?.type === 'list_reply') && messageEvent.chat_id) {
          try {
            // Extract button/list title
            let buttonTitle = "";
            if (messageEvent.reply?.type === 'buttons_reply') {
              buttonTitle = messageEvent.reply.buttons_reply?.title || "";
            } else if (messageEvent.reply?.type === 'list_reply') {
              buttonTitle = messageEvent.reply.list_reply?.title || "";
            }
            
            // Extract phone from chat_id (format: "PHONE@s.whatsapp.net")
            const chatId = messageEvent.chat_id || "";
            const phone = chatId.split('@')[0];
            
            // If we have both button title and phone, check against keywords
            if (buttonTitle && buttonTitle.trim().length > 0 && phone) {
              const buttonTitleNormalized = buttonTitle.trim();
              
              // Load subscriber keywords from settings
              const keywordsSetting = await storage.getSetting("subscriber_keywords");
              const keywords = keywordsSetting?.value 
                ? JSON.parse(keywordsSetting.value) 
                : { subscribe: ["Subscribe"], unsubscribe: ["Unsubscribe"] };
              
              // Check if button title matches any subscribe keyword (case-insensitive)
              const matchesSubscribe = keywords.subscribe.some((kw: string) => 
                kw.toLowerCase() === buttonTitleNormalized.toLowerCase()
              );
              
              // Check if button title matches any unsubscribe keyword (case-insensitive)
              const matchesUnsubscribe = keywords.unsubscribe.some((kw: string) => 
                kw.toLowerCase() === buttonTitleNormalized.toLowerCase()
              );
              
              // If keyword matches, upsert subscriber
              if (matchesSubscribe || matchesUnsubscribe) {
                const status = matchesSubscribe ? 'subscribed' : 'unsubscribed';
                
                await storage.upsertSubscriber({
                  userId: numericUserId,
                  phone: phone,
                  name: "", // Default empty name, can be edited later
                  status: status
                });
                
                console.log(`[Subscriber] ${phone} ${status} via button: "${buttonTitle}"`);
              }
            }
          } catch (subscriberError: any) {
            // Log error but don't fail the webhook - subscriber tracking is non-critical
            console.error(`[Subscriber] Error processing subscriber: ${subscriberError.message}`);
          }
        }
      }

      // Update the message record
      if (Object.keys(updateData).length > 1) { // More than just updatedAt
        await db
          .update(messages)
          .set(updateData)
          .where(eq(messages.id, message.id));
        
        console.log(`[Bulk Webhook] Updated message ${message.id} with status: ${newStatus || 'REPLIED'}`);

        // Recompute job statistics
        const allMessages = await db
          .select()
          .from(messages)
          .where(eq(messages.jobId, jobId));

        const jobStats = {
          queued: allMessages.filter(m => m.status === 'QUEUED').length,
          pending: allMessages.filter(m => m.status === 'PENDING').length,
          sent: allMessages.filter(m => m.status === 'SENT').length,
          delivered: allMessages.filter(m => m.status === 'DELIVERED').length,
          read: allMessages.filter(m => m.status === 'READ').length,
          failed: allMessages.filter(m => m.status === 'FAILED').length,
          replied: allMessages.filter(m => m.status === 'REPLIED').length,
          updatedAt: new Date(),
        };

        // Update job with new statistics
        await db
          .update(jobs)
          .set(jobStats)
          .where(eq(jobs.id, jobId));

        console.log(`[Bulk Webhook] Updated job ${jobId} stats:`, jobStats);

        // TODO: Send real-time update via WebSocket/SSE
        // This will be implemented in the next task
      }

      res.json({ success: true });
    } catch (error: any) {
      console.error("[Bulk Webhook] Error:", error);
      
      // Log webhook error (best effort - don't fail if logging fails)
      try {
        const userIdNum = parseInt(req.params.userId);
        if (!isNaN(userIdNum)) {
          await storage.createBulkLog({
            userId: userIdNum,
            jobId: null as any,
            level: 'error',
            category: 'error',
            message: `Webhook processing error: ${error.message}`,
            meta: { error: error.message, stack: error.stack?.substring(0, 500) },
          });
        }
      } catch (logError) {
        console.warn("[Bulk Webhook] Failed to log error:", logError);
      }
      
      res.status(500).json({ error: "Webhook processing failed", message: error.message });
    }
  });

  // Bulk message logs (for debugging bulk send operations)
  app.get("/api/bulk-logs", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const level = req.query.level as string | undefined;
      const category = req.query.category as string | undefined;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 100;

      const logs = await storage.getBulkLogs({
        userId,
        level,
        category,
        limit,
      });

      res.json(logs);
    } catch (error: any) {
      console.error("Get bulk logs error:", error);
      res.status(500).json({ error: "Failed to fetch bulk logs" });
    }
  });

  // Helper function to track sent interactive messages
  async function trackSentMessage(workflowId: number | undefined, messageId: string, phone: string, messageType: string) {
    if (!workflowId || !messageId) return;
    
    try {
      await db.insert(sentMessages).values({
        workflowId,
        messageId,
        phone,
        messageType,
      });
      console.log(`[Message Tracking] Recorded ${messageType} message ${messageId} for workflow ${workflowId}`);
    } catch (trackError) {
      console.error(`[Message Tracking] Failed to track message: ${trackError}`);
      // Don't fail the send if tracking fails
    }
  }

  // Resolve the channel that should send a workflow reply. When the inbound
  // webhook carried a `channel_id` we prefer that exact channel (so replies go
  // out on the number the customer messaged); otherwise fall back to the user's
  // first active/authorized channel (sandbox/test and legacy paths).
  async function resolveSendChannel(
    workflowUserId: number,
    preferredChannelId?: number | null
  ): Promise<any> {
    const userChannels = await storage.getChannelsForUser(workflowUserId);
    const chosen = pickSendChannel(userChannels as any[], preferredChannelId);

    // Silent in the normal case (inbound channel reused). A warning here means a
    // reply is about to leave on a number the customer did not message, so it is
    // worth surfacing exactly once per send.
    if (preferredChannelId != null && chosen?.id !== preferredChannelId) {
      console.warn(
        `[SendChannel] Inbound channel ${preferredChannelId} is not sendable for user ${workflowUserId}; ` +
          `falling back to channel ${chosen?.id ?? "none"}.`
      );
    }

    return chosen;
  }

  // Helper to send an AI Agent `send_buttons` bubble as a WhatsApp interactive
  // button message (Phase 2). Mirrors the quickReply payload: a single button
  // body with up to 3 quick_reply buttons, each id being an AI node handle id.
  async function sendAiButtonMessage(
    phone: string,
    bodyText: string,
    buttons: { id: string; title: string }[],
    workflowUserId: number,
    workflowId?: number,
    preferredChannelId?: number | null
  ): Promise<any> {
    const activeChannel = await resolveSendChannel(workflowUserId, preferredChannelId);
    if (!activeChannel) {
      throw new Error("No active authorized channel found for user");
    }

    const payload: any = {
      to: phone,
      type: "button",
      body: { text: bodyText || "Please choose an option:" },
      action: {
        buttons: buttons.slice(0, 3).map((b) => ({
          type: "quick_reply",
          title: String(b.title || "").slice(0, 20),
          id: b.id,
        })),
      },
    };

    const response = await messaging.sendMessage(activeChannel, phone, { kind: "interactive", ...payload });
    markBotSend(response);
    await trackSentMessage(workflowId, response?.id, phone, "ai_buttons");
    return response;
  }

  // Helper to send an AI Agent `send_list` bubble as a WhatsApp interactive list
  // message (Phase 2.5). Mirrors the `listMessage` node payload: one section with
  // up to 10 rows, each id being a declared `config.listRows[].id`.
  async function sendAiListMessage(
    phone: string,
    bodyText: string,
    rows: { id: string; title: string; description?: string }[],
    workflowUserId: number,
    workflowId?: number,
    preferredChannelId?: number | null
  ): Promise<any> {
    const activeChannel = await resolveSendChannel(workflowUserId, preferredChannelId);
    if (!activeChannel) {
      throw new Error("No active authorized channel found for user");
    }

    const payload: any = {
      to: phone,
      type: "list",
      body: { text: bodyText || "Please choose:" },
      action: {
        list: {
          label: "Choose option",
          sections: [
            {
              title: "Options",
              rows: rows.slice(0, 10).map((r) => ({
                id: r.id,
                title: String(r.title || "").slice(0, 24),
                description: String(r.description || "").slice(0, 72),
              })),
            },
          ],
        },
      },
    };

    const response = await messaging.sendMessage(activeChannel, phone, { kind: "interactive", ...payload });
    markBotSend(response);
    await trackSentMessage(workflowId, response?.id, phone, "ai_list");
    return response;
  }

  // Helper function to send node message via WHAPI
  async function sendNodeMessageInner(phone: string, node: any, workflowUserId: number, workflowId?: number, context?: any, preferredChannelId?: number | null): Promise<any> {
    const nodeType = node.data?.type || node.data?.nodeType;

    // Resolve {{variable}} placeholders in message text using the current
    // conversation context. Mirrors the HTTP node's template behaviour: a
    // missing variable resolves to an empty string, and text with no
    // placeholders is returned unchanged.
    const ctx = context || {};
    const resolve = (value: any): any => {
      if (typeof value === 'string') return resolveCaptureTemplate(value, ctx);
      if (Array.isArray(value)) return value.map(resolve);
      if (value && typeof value === 'object') {
        const out: Record<string, any> = {};
        for (const key of Object.keys(value)) out[key] = resolve(value[key]);
        return out;
      }
      return value;
    };
    const config = resolve(node.data?.config || {});

    // Resolve the channel that received the inbound message (when known), else
    // fall back to the user's first active/authorized channel.
    const activeChannel = await resolveSendChannel(workflowUserId, preferredChannelId);

    if (!activeChannel) {
      throw new Error("No active authorized channel found for user");
    }

    // Simple Text Message
    if (nodeType === 'message.text') {
      return await messaging.sendMessage(activeChannel, phone, {
        kind: "text",
        body: config.text || 'No message',
      });
    }

    // Text Input prompt (Phase 4A-1). Sends the static prompt; the reply is
    // captured by the text webhook branch when currentNodeId points at this node.
    else if (nodeType === 'input.text') {
      return await messaging.sendMessage(activeChannel, phone, {
        kind: "text",
        body: config.prompt || 'Please type your response.',
      });
    }

    // Media Message (image/video/audio/document)
    else if (nodeType === 'message.media') {
      return await messaging.sendMessage(activeChannel, phone, {
        kind: "media",
        media: config.mediaUrl || '',
        caption: config.caption,
        mediaType: config.mediaType || 'Document',
      });
    }

    // Location Message
    else if (nodeType === 'message.location') {
      return await messaging.sendMessage(activeChannel, phone, {
        kind: "location",
        latitude: parseFloat(config.latitude) || 0,
        longitude: parseFloat(config.longitude) || 0,
        name: config.name,
        address: config.address,
      });
    }

    // Quick Reply Buttons
    else if (nodeType === 'quickReply') {
      const payload: any = {
        to: phone,
        type: 'button',
      };
      if (config.headerText) payload.header = { text: config.headerText };
      payload.body = { text: config.bodyText || 'No message' };
      if (config.footerText) payload.footer = { text: config.footerText };
      
      const buttons = (config.buttons || [])
        .filter((btn: any) => btn.title && btn.id)
        .map((btn: any) => ({
          type: 'quick_reply',
          title: btn.title,
          id: btn.id,
        }));
      
      payload.action = { buttons };
      const response = await messaging.sendMessage(activeChannel, phone, { kind: "interactive", ...payload });
      await trackSentMessage(workflowId, response?.id, phone, 'quickReply');
      return response;
    }

    // Quick Reply with Image
    else if (nodeType === 'quickReplyImage') {
      const payload: any = {
        to: phone,
        type: 'button',
        media: config.mediaUrl,
      };
      payload.body = { text: config.bodyText || 'No message' };
      if (config.footerText) payload.footer = { text: config.footerText };
      
      const buttons = (config.buttons || [])
        .filter((btn: any) => btn.title && btn.id)
        .map((btn: any) => ({
          type: 'quick_reply',
          title: btn.title,
          id: btn.id,
        }));
      
      payload.action = { buttons };
      const response = await messaging.sendMessage(activeChannel, phone, { kind: "interactive", ...payload });
      await trackSentMessage(workflowId, response?.id, phone, 'quickReplyImage');
      return response;
    }

    // Quick Reply with Video
    else if (nodeType === 'quickReplyVideo') {
      const payload: any = {
        to: phone,
        type: 'button',
        media: config.mediaUrl,
        no_encode: true,
      };
      payload.body = { text: config.bodyText || 'No message' };
      if (config.footerText) payload.footer = { text: config.footerText };
      
      const buttons = (config.buttons || [])
        .filter((btn: any) => btn.title && btn.id)
        .map((btn: any) => ({
          type: 'quick_reply',
          title: btn.title,
          id: btn.id,
        }));
      
      payload.action = { buttons };
      const response = await messaging.sendMessage(activeChannel, phone, { kind: "interactive", ...payload });
      await trackSentMessage(workflowId, response?.id, phone, 'quickReplyVideo');
      return response;
    }

    // List Message
    else if (nodeType === 'listMessage') {
      const sections = (config.sections || []).map((section: any) => ({
        title: section.title || 'Options',
        rows: (section.rows || [])
          .filter((row: any) => row.title && row.id)
          .map((row: any) => ({
            id: row.id,
            title: row.title,
            description: row.description || '',
          })),
      }));
      
      const payload: any = {
        to: phone,
        type: 'list',
      };
      if (config.headerText) payload.header = { text: config.headerText };
      payload.body = { text: config.bodyText || 'No message' };
      if (config.footerText) payload.footer = { text: config.footerText };
      
      payload.action = {
        list: {
          sections,
          label: config.buttonLabel || 'Choose option',
        },
      };
      const response = await messaging.sendMessage(activeChannel, phone, { kind: "interactive", ...payload });
      await trackSentMessage(workflowId, response?.id, phone, 'listMessage');
      return response;
    }

    // Buttons (Call/URL/Copy mixed buttons - up to 3)
    else if (nodeType === 'buttons') {
      const payload: any = {
        to: phone,
        type: 'button',
      };
      if (config.headerText) payload.header = { text: config.headerText };
      payload.body = { text: config.bodyText || 'No message' };
      if (config.footerText) payload.footer = { text: config.footerText };
      
      // Map all buttons with their respective types
      // Handle both old format (kind/value) and new format (type/phone_number/url)
      const buttons = (config.buttons || [])
        .filter((btn: any) => btn.title && btn.id)
        .map((btn: any) => {
          // Normalize button type (handle both "kind" and "type" fields)
          let buttonType = btn.type || btn.kind;
          
          // Map old "kind" values to WHAPI "type" values
          if (buttonType === 'phone_number') buttonType = 'call';
          
          const button: any = {
            type: buttonType, // 'call', 'url', or 'copy'
            title: btn.title,
            id: btn.id,
          };
          
          // Add type-specific properties
          // Handle both old format (value) and new format (phone_number/url/copy_code)
          if (buttonType === 'call') {
            button.phone_number = btn.phone_number || btn.value;
          } else if (buttonType === 'url') {
            button.url = btn.url || btn.value;
          } else if (buttonType === 'copy') {
            button.copy_code = btn.copy_code || btn.value;
          }
          
          return button;
        });
      
      payload.action = { buttons };
      return await messaging.sendMessage(activeChannel, phone, { kind: "interactive", ...payload });
    }

    // Call Button
    else if (nodeType === 'callButton') {
      const payload: any = {
        to: phone,
        type: 'button',
      };
      if (config.headerText) payload.header = { text: config.headerText };
      payload.body = { text: config.bodyText || 'No message' };
      if (config.footerText) payload.footer = { text: config.footerText };
      
      payload.action = {
        buttons: [{
          type: 'call',
          title: config.buttonTitle || 'Call us',
          id: config.buttonId || 'call_btn',
          phone_number: config.phoneNumber,
        }],
      };
      return await messaging.sendMessage(activeChannel, phone, { kind: "interactive", ...payload });
    }

    // URL Button
    else if (nodeType === 'urlButton') {
      const payload: any = {
        to: phone,
        type: 'button',
      };
      if (config.headerText) payload.header = { text: config.headerText };
      payload.body = { text: config.bodyText || 'No message' };
      if (config.footerText) payload.footer = { text: config.footerText };
      
      payload.action = {
        buttons: [{
          type: 'url',
          title: config.buttonTitle || 'Visit Website',
          id: config.buttonId || 'url_btn',
          url: config.url,
        }],
      };
      return await messaging.sendMessage(activeChannel, phone, { kind: "interactive", ...payload });
    }

    // Copy/OTP Button
    else if (nodeType === 'copyButton') {
      const payload: any = {
        to: phone,
        type: 'button',
      };
      if (config.headerText) payload.header = { text: config.headerText };
      payload.body = { text: config.bodyText || 'No message' };
      if (config.footerText) payload.footer = { text: config.footerText };
      
      payload.action = {
        buttons: [{
          type: 'copy',
          title: config.buttonTitle || 'Copy OTP',
          id: config.buttonId || 'copy_btn',
          copy_code: config.copyCode,
        }],
      };
      return await messaging.sendMessage(activeChannel, phone, { kind: "interactive", ...payload });
    }

    // Carousel
    else if (nodeType === 'carousel') {
      console.log(`[CAROUSEL DEBUG] Sending carousel to ${phone} for workflow ${workflowId}`);
      
      const response = await messaging.sendMessage(activeChannel, phone, {
        kind: "carousel",
        body: { text: config.bodyText || 'Check out our offerings!' },
        cards: (config.cards || []).map((card: any) => ({
          id: card.id,
          media: { media: card.media },
          text: card.text,
          buttons: (card.buttons || []).map((btn: any) => {
            if (btn.type === 'url') {
              return {
                type: 'url',
                title: btn.title,
                id: btn.id,
                url: btn.url,
              };
            }
            return {
              type: 'quick_reply',
              title: btn.title,
              id: btn.id,
            };
          }),
        })),
      });
      
      // DEBUG: Log the full WHAPI response to see what ID field is available
      console.log(`[CAROUSEL DEBUG] WHAPI response:`, JSON.stringify(response, null, 2));
      console.log(`[CAROUSEL DEBUG] response.id = ${response?.id}`);
      console.log(`[CAROUSEL DEBUG] response.message_id = ${(response as any)?.message_id}`);
      console.log(`[CAROUSEL DEBUG] response.sent?.id = ${(response as any)?.sent?.id}`);
      
      // Track sent message for button click routing
      // Try multiple possible ID fields from WHAPI response
      const messageId = response?.id || (response as any)?.message_id || (response as any)?.sent?.id || (response as any)?.sent?.message_id;
      console.log(`[CAROUSEL DEBUG] Final messageId to track: ${messageId}`);
      
      if (messageId) {
        await trackSentMessage(workflowId, messageId, phone, 'carousel');
        console.log(`[CAROUSEL DEBUG] Tracked carousel message ${messageId} for workflow ${workflowId}`);
      } else {
        console.error(`[CAROUSEL DEBUG] WARNING: No message ID found in WHAPI response - button clicks won't be routed!`);
      }
      
      return response;
    }

    console.log(`Unsupported node type: ${nodeType}`);
    return { success: false, message: "Unsupported node type" };
  }

  /**
   * Bot send wrapper: every workflow node message is authored by the chatbot.
   * Marking the provider message id lets the Inbox tag the `from_me` echo as
   * `sender = 'bot'` (the "Chatbot" filter depends on it). A human reply is
   * never tagged and lands as `agent`.
   */
  async function sendNodeMessage(phone: string, node: any, workflowUserId: number, workflowId?: number, context?: any, preferredChannelId?: number | null): Promise<any> {
    const response = await sendNodeMessageInner(phone, node, workflowUserId, workflowId, context, preferredChannelId);
    markBotSend(response);
    return response;
  }

  /**
   * Phase 4A-1 — resume a workflow after an input.text reply.
   *
   * The main execution loop lives inside the button_reply branch and cannot be
   * entered from the text branch without refactoring it. This helper mirrors
   * the non-booking subset of that loop (condition / setVariable / HTTP /
   * message / input.text) and is bounded to 25 node transitions to avoid
   * cycles. It never throws: per-node failures are logged and recorded on the
   * execution log.
   *
   * Accepted 4A-1 limitation: booking.* nodes are NOT executed here. Booking
   * nodes must be reached via a button reply.
   */
  /**
   * Phase 4A-2a — resume a workflow after an input.text reply.
   *
   * Thin wrapper over the shared runner (./workflows/flowRunner). The contract is
   * unchanged from 4A-1: bounded to 25 transitions, never throws, and booking.*
   * nodes are not executed here (they must be reached via a button reply).
   */
  async function resumeFlowAfterTextInput(
    phone: string,
    activeWorkflow: any,
    state: any,
    context: any,
    startNodeId: string | null,
    incomingMessage: any,
    executionLog: any,
    preferredChannelId?: number | null
  ): Promise<void> {
    const definition = (activeWorkflow.definitionJson || {}) as { nodes?: any[]; edges?: any[] };

    const liveHost: FlowHost = {
      errorPolicy: 'stop',
      maxSteps: FLOW_STEP_LIMITS.textResume,

      checkAiStudioAccess: async () => resolveAiStudioAccess(activeWorkflow.userId),

      sendMessage: async (node, nodeId) => {
        const response = await sendNodeMessage(
          phone,
          node,
          activeWorkflow.userId,
          activeWorkflow.id,
          state.context,
          preferredChannelId
        );
        executionLog.responsesSent.push(response);
        return { ok: true, payload: response };
      },

      runHttp: async (node, nodeId, ctx) => {
        const httpResult = await executeHttpNode(
          node,
          { ...state, context: ctx } as any,
          incomingMessage,
          { phone, userId: activeWorkflow.userId }
        );

        executionLog.responsesSent.push({
          nodeId,
          nodeType: 'action.http_request',
          success: httpResult.success,
          handle: httpResult.nextHandle,
          result: httpResult.result,
        });

        return {
          ok: httpResult.success,
          nextHandle: httpResult.nextHandle,
          context: httpResult.stateUpdate,
        };
      },

      runGoogleSheets: async (node, nodeId, ctx) => {
        const sheetsResult = await executeGoogleSheetsWorkflowNode(
          node,
          { ...state, context: ctx } as any,
          incomingMessage,
          { phone, userId: activeWorkflow.userId }
        );

        executionLog.responsesSent.push({
          nodeId,
          nodeType: 'action.google_sheets',
          success: sheetsResult.success,
          handle: sheetsResult.nextHandle,
          result: sheetsResult.result,
        });

        return {
          ok: sheetsResult.success,
          nextHandle: sheetsResult.nextHandle,
          context: sheetsResult.stateUpdate,
        };
      },

      // Text-resume is the path that actually runs for WhatsApp: an AI turn is
      // always triggered by a text reply. Omitting this host method would stop
      // the flow with `unsupported_node`.
      runAi: async (node, nodeId, ctx, userMessage) => {
        const aiIncoming = userMessage
          ? { ...incomingMessage, text: { body: userMessage } }
          : incomingMessage;

        const aiResult = await executeAiAgentWorkflowNode(
          node,
          { ...state, context: ctx } as any,
          aiIncoming,
          { phone, userId: activeWorkflow.userId },
          { channel: 'whatsapp', workflowId: activeWorkflow.id, businessName: activeWorkflow.name }
        );

        executionLog.responsesSent.push({
          nodeId,
          nodeType: 'action.ai_agent',
          success: aiResult.success,
          handle: aiResult.nextHandle,
          result: {
            provider: aiResult.result.provider,
            model: aiResult.result.model,
            finishReason: aiResult.result.finishReason,
            usage: aiResult.result.usage,
            latencyMs: aiResult.result.latencyMs,
            error: aiResult.result.error,
          },
        });

        // Phase 4b: persist the AI turn trace for the Webhook Logs page.
        executionLog.triggerData.aiTrace = aiResult.aiTrace;

        // Phase 2: `send_buttons` → direct WhatsApp interactive button message.
        if (aiResult.nextHandle === 'buttons') {
          const selectedButtons = (aiResult.result.buttons || []).slice(0, 3);
          const buttonText = aiResult.result.buttonText || 'Please choose an option:';
          if (selectedButtons.length > 0) {
            try {
              const response = await sendAiButtonMessage(
                phone,
                buttonText,
                selectedButtons,
                activeWorkflow.userId,
                activeWorkflow.id,
                preferredChannelId
              );
              executionLog.responsesSent.push({
                nodeId,
                nodeType: 'action.ai_agent',
                success: true,
                handle: 'buttons',
                messageType: 'ai_buttons',
                result: response,
              });
            } catch (sendError: any) {
              console.error(`[AI Buttons] Failed to send buttons for node ${nodeId}: ${sendError.message}`);
              executionLog.responsesSent.push({
                nodeId,
                nodeType: 'action.ai_agent',
                success: false,
                handle: 'buttons',
                error: sendError.message,
              });
            }
          }
        }

        // Phase 2.5: `send_list` → WhatsApp interactive list message.
        if (aiResult.nextHandle === 'list') {
          const rows = (aiResult.result.listRows || []).slice(0, 10);
          const listTitle = aiResult.result.listTitle || 'Please choose:';
          if (rows.length > 0) {
            try {
              const response = await sendAiListMessage(
                phone,
                listTitle,
                rows,
                activeWorkflow.userId,
                activeWorkflow.id,
                preferredChannelId
              );
              executionLog.responsesSent.push({
                nodeId,
                nodeType: 'action.ai_agent',
                success: true,
                handle: 'list',
                messageType: 'ai_list',
                result: response,
              });
            } catch (sendError: any) {
              console.error(`[AI List] Failed to send list for node ${nodeId}: ${sendError.message}`);
              executionLog.responsesSent.push({
                nodeId,
                nodeType: 'action.ai_agent',
                success: false,
                handle: 'list',
                error: sendError.message,
              });
            }
          }
        }

        return {
          ok: aiResult.success,
          nextHandle: aiResult.nextHandle,
          context: aiResult.stateUpdate,
        };
      },

      runHandover: async (node, nodeId, ctx) => {
        const config = node?.data?.config || {};
        const channelId = Number(config.channelId);
        if (!Number.isInteger(channelId) || channelId <= 0) {
          return { ok: false, nextHandle: 'error', context: ctx, detail: { reason: 'no_channel_selected' } };
        }
        const channel = await storage.getChannel(channelId);
        if (!channel || channel.userId !== activeWorkflow.userId) {
          return { ok: false, nextHandle: 'error', context: ctx, detail: { reason: 'invalid_channel' } };
        }
        try {
          const result = await applyHandover(activeWorkflow.userId, channel.id, phone, {
            labelId: config.labelId,
            agentId: config.agentId,
            departmentId: config.departmentId,
            branchId: config.branchId,
            resolved: config.resolved,
          });
          executionLog.responsesSent.push({ nodeId, nodeType: 'action.handover', success: true, result });
          return { ok: true, nextHandle: 'success', context: ctx, detail: { result } };
        } catch (error: any) {
          return { ok: false, nextHandle: 'error', context: ctx, detail: { reason: error?.message || 'handover_failed' } };
        }
      },

      persist: async (ctx, cursor, mode) => {
        // Keep the in-memory context current so sendMessage can resolve
        // {{variables}} against the latest values (mirrors the button path).
        state = { ...state, context: ctx };
        if (mode === 'none') return;

        if (mode === 'context') {
          await db
            .update(conversationStates)
            .set({ context: ctx, updatedAt: new Date() })
            .where(eq(conversationStates.id, state.id));
          return;
        }

        await db
          .update(conversationStates)
          .set({
            lastMessageAt: new Date(),
            currentNodeId: cursor,
            context: ctx,
            updatedAt: new Date(),
          })
          .where(eq(conversationStates.id, state.id));
      },

      recordTrace: (entry) => {
        if (entry.nodeType === 'condition') {
          executionLog.responsesSent.push({
            nodeId: entry.nodeId,
            nodeType: 'condition',
            result: (entry.detail as any)?.result,
            handle: entry.handle,
            success: true,
          });
        } else if (entry.nodeType === 'setVariable') {
          executionLog.responsesSent.push({
            nodeId: entry.nodeId,
            nodeType: 'setVariable',
            variable: (entry.detail as any)?.variable,
            success: true,
          });
        } else if (
          entry.outcome === 'stopped' &&
          (entry.detail as any)?.reason === 'unsupported_node'
        ) {
          executionLog.responsesSent.push({
            nodeId: entry.nodeId,
            nodeType: entry.nodeType,
            success: false,
            error: 'unsupported_after_text_input',
          });
        }
      },
    };

    const result = await runFlow({
      definition,
      startNodeId,
      context,
      host: liveHost,
    });

    if (result.error) {
      executionLog.errorMessage = result.error.message;
    }

    if (result.stopReason === 'step_limit') {
      console.warn(
        `[Flow] Step limit (${liveHost.maxSteps}) reached after text input - stopping to avoid a cycle`
      );
      executionLog.errorMessage = `Flow step limit (${liveHost.maxSteps}) reached after text input`;
    }
  }

  // Test HTTP Request Node
  app.post("/api/workflows/test-http-request", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { config, testContext } = req.body;

      if (!config || !config.url) {
        return res.status(400).json({ error: "HTTP request configuration with URL is required" });
      }

      // Build minimal execution context for testing
      const executionContext = testContext || {};

      // Use the HTTP executor to perform the request
      const { performHttpRequest } = await import("./workflows/httpExecutor");
      const result = await performHttpRequest(config, executionContext);

      // Return test results
      res.json({
        success: result.success,
        status: result.status,
        statusText: result.statusText,
        data: result.data,
        mappedVariables: result.mappedVariables,
        error: result.error,
      });
    } catch (error: any) {
      console.error("Test HTTP request error:", error);
      res.status(500).json({ 
        success: false,
        error: error.message || "Failed to test HTTP request" 
      });
    }
  });

  // Test Google Sheets Node
  app.post("/api/workflows/test-google-sheets", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { config, testContext } = req.body;

      if (!config || !config.spreadsheetId) {
        return res.status(400).json({ error: "Google Sheets configuration with spreadsheetId is required" });
      }

      // Build minimal execution context for testing
      const executionContext = testContext || {};

      // Use the Google Sheets executor to perform the operation
      const { executeGoogleSheetsNode } = await import("./workflows/googleSheetsExecutor");
      const result = await executeGoogleSheetsNode(config, executionContext);

      res.json({
        success: result.success,
        operation: result.operation,
        found: result.found,
        rowIndex: result.rowIndex,
        data: result.data,
        mappedVariables: result.mappedVariables,
        error: result.error,
      });
    } catch (error: any) {
      console.error("Test Google Sheets error:", error);
      res.status(500).json({
        success: false,
        error: error.message || "Failed to test Google Sheets node",
      });
    }
  });

  // List all tab names in a Google Sheet (for the AI Agent tab-checkbox UI)
  app.post("/api/workflows/list-sheet-tabs", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { spreadsheetId } = req.body || {};

      if (typeof spreadsheetId !== "string" || !spreadsheetId.trim()) {
        return res.status(400).json({ success: false, error: "spreadsheetId is required" });
      }

      const { listSheetTabs } = await import("./workflows/googleSheetsExecutor");
      const result = await listSheetTabs(spreadsheetId.trim());

      if (!result.success) {
        return res.status(400).json(result);
      }
      res.json(result);
    } catch (error: any) {
      console.error("List sheet tabs error:", error);
      res.status(500).json({
        success: false,
        tabs: [],
        error: error.message || "Failed to list sheet tabs",
      });
    }
  });

  // Detect headers for the AI Agent's Google Sheets data source (two-tab model)
  app.post("/api/workflows/test-sheet-headers", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { spreadsheetId, tab } = req.body || {};

      if (typeof spreadsheetId !== "string" || !spreadsheetId.trim()) {
        return res.status(400).json({ success: false, error: "spreadsheetId is required" });
      }
      if (typeof tab !== "string" || !tab.trim()) {
        return res.status(400).json({ success: false, error: "tab is required" });
      }

      const { fetchSheetHeaders } = await import("./workflows/googleSheetsExecutor");
      const result = await fetchSheetHeaders(spreadsheetId.trim(), tab.trim());

      if (!result.success) {
        return res.status(400).json(result);
      }
      res.json(result);
    } catch (error: any) {
      console.error("Test sheet headers error:", error);
      res.status(500).json({
        success: false,
        headers: [],
        rowCount: 0,
        sample: [],
        error: error.message || "Failed to detect sheet headers",
      });
    }
  });

  // Test AI Agent Node
  app.post("/api/workflows/test-ai", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const { config, testContext, message } = req.body;

      if (!config || typeof config !== "object") {
        return res.status(400).json({ error: "AI Agent configuration is required" });
      }

      // Never call a provider with an empty user turn.
      const userMessage =
        typeof message === "string" && message.trim() ? message.trim() : "Hello!";

      // Test mode ignores production-safety enforcement (schedule / usage / per-user
      // caps live in the wrapper or the executor's gates), but keeps every tool the
      // real node would offer — buttons, list, handover and `lookup_sheet`.
      const testConfig = {
        ...config,
        aiSchedule: undefined,
        usageLimits: undefined,
        maxAiCallsPerDay: undefined,
      };

      const { executeAiAgentNode } = await import("./workflows/aiAgentExecutor");
      const result = await executeAiAgentNode(testConfig, {
        nodeId: "test",
        context: testContext || {},
        userMessage,
        channel: "sandbox",
        useHistory: false, // ad-hoc test: no history read/write
      });

      res.json({
        success: result.success,
        provider: result.provider,
        model: result.model,
        text: result.text,
        finishReason: result.finishReason,
        usage: result.usage,
        latencyMs: result.latencyMs,
        attempts: result.attempts,
        nextHandle: result.nextHandle,
        toolCalls: result.toolCalls,
        error: result.error,
        reason: result.reason,
      });
    } catch (error: any) {
      console.error("Test AI Agent error:", error);
      res.status(500).json({
        success: false,
        error: error.message || "Failed to test AI Agent node",
      });
    }
  });

  // ============================================================================
  // ADMIN SETTINGS ROUTES
  // ============================================================================

  // Get bulk send speed settings
  app.get("/api/admin/settings/bulk-speed", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const minDelay = await storage.getSetting("bulk_send_min_delay");
      const maxDelay = await storage.getSetting("bulk_send_max_delay");
      
      res.json({
        minDelay: minDelay?.value || "10",
        maxDelay: maxDelay?.value || "20",
      });
    } catch (error: any) {
      console.error("Get bulk speed settings error:", error);
      res.status(500).json({ error: "Failed to get settings" });
    }
  });

  // Update bulk send speed settings
  app.put("/api/admin/settings/bulk-speed", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const { minDelay, maxDelay } = req.body;
      
      if (minDelay) await storage.setSetting("bulk_send_min_delay", minDelay.toString());
      if (maxDelay) await storage.setSetting("bulk_send_max_delay", maxDelay.toString());

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE_SETTINGS",
        meta: {
          entity: "settings",
          updates: Object.keys(req.body),
          adminId: req.userId
        },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Update settings error:", error);
      res.status(500).json({ error: "Failed to update settings" });
    }
  });

  // Get HTTP allowlist settings
  app.get("/api/admin/settings/http-allowlist", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const setting = await storage.getSetting("http_allowed_domains");
      const allowedDomains = setting?.value ? JSON.parse(setting.value) : [];
      
      res.json({ allowedDomains });
    } catch (error: any) {
      console.error("Get HTTP allowlist settings error:", error);
      res.status(500).json({ error: "Failed to get settings" });
    }
  });

  // Update HTTP allowlist settings
  app.put("/api/admin/settings/http-allowlist", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const { allowedDomains } = req.body;
      
      if (!Array.isArray(allowedDomains)) {
        return res.status(400).json({ error: "allowedDomains must be an array" });
      }

      // Normalize + validate all domains (strip protocol + trailing slash, lowercase)
      const domainPattern = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
      const normalizedDomains = allowedDomains.map((domain: any) => {
        if (typeof domain !== 'string') return '';
        return domain.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
      });
      for (const domain of normalizedDomains) {
        if (!domainPattern.test(domain)) {
          return res.status(400).json({ error: `Invalid domain: ${domain}` });
        }
      }

      await storage.setSetting("http_allowed_domains", JSON.stringify(normalizedDomains));

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE_SETTINGS",
        meta: {
          entity: "http_allowlist",
          domainCount: normalizedDomains.length,
          adminId: req.userId
        },
      });

      res.json({ success: true, allowedDomains: normalizedDomains });
    } catch (error: any) {
      console.error("Update HTTP allowlist settings error:", error);
      res.status(500).json({ error: "Failed to update settings" });
    }
  });

  // Get auth settings (public - needed for home page)
  app.get("/api/settings/auth", async (req: Request, res: Response) => {
    try {
      const enableSignin = await storage.getSetting("enable_signin");
      const enableSignup = await storage.getSetting("enable_signup");
      const signupButtonText = await storage.getSetting("signup_button_text");
      
      res.json({
        enableSignin: enableSignin?.value !== "false", // Default true
        enableSignup: enableSignup?.value !== "false", // Default true
        signupButtonText: signupButtonText?.value || "Start Free Trial", // Default text
      });
    } catch (error: any) {
      console.error("Get auth settings error:", error);
      res.status(500).json({ error: "Failed to get settings" });
    }
  });

  // Update auth settings (admin only)
  app.put("/api/admin/settings/auth", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const { enableSignin, enableSignup, signupButtonText } = req.body;
      
      if (typeof enableSignin === "boolean") {
        await storage.setSetting("enable_signin", enableSignin.toString());
      }
      if (typeof enableSignup === "boolean") {
        await storage.setSetting("enable_signup", enableSignup.toString());
      }
      if (typeof signupButtonText === "string") {
        await storage.setSetting("signup_button_text", signupButtonText.trim() || "Start Free Trial");
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE_SETTINGS",
        meta: {
          entity: "auth_settings",
          updates: { enableSignin, enableSignup, signupButtonText },
          adminId: req.userId
        },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Update auth settings error:", error);
      res.status(500).json({ error: "Failed to update settings" });
    }
  });

  // Get default page access settings
  app.get("/api/admin/settings/default-page-access", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const pageAccessSetting = await storage.getSetting("default_page_access");
      
      // Default page access for new users
      const defaultPageAccess = {
        dashboard: true,
        channels: false,
        send: false,
        templates: false,
        workflows: false,
        outbox: false,
        logs: false,
        bulkLogs: false,
        captureList: false,
        pricing: true,
        settings: false,
        balances: false,
        whapiSettings: false,
      };
      
      const pageAccess = pageAccessSetting?.value 
        ? JSON.parse(pageAccessSetting.value) 
        : defaultPageAccess;
      
      res.json({ pageAccess });
    } catch (error: any) {
      console.error("Get default page access error:", error);
      res.status(500).json({ error: "Failed to get settings" });
    }
  });

  // Update default page access settings (admin only)
  app.put("/api/admin/settings/default-page-access", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const { pageAccess } = req.body;
      
      if (pageAccess && typeof pageAccess === "object") {
        await storage.setSetting("default_page_access", JSON.stringify(pageAccess));
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE_SETTINGS",
        meta: {
          entity: "default_page_access",
          updates: pageAccess,
          adminId: req.userId
        },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Update default page access error:", error);
      res.status(500).json({ error: "Failed to update settings" });
    }
  });

  // Get default theme setting
  app.get("/api/admin/settings/default-theme", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const themeSetting = await storage.getSetting("default_theme");
      const defaultTheme = themeSetting?.value || "dark"; // Default to dark
      
      res.json({ defaultTheme });
    } catch (error: any) {
      console.error("Get default theme error:", error);
      res.status(500).json({ error: "Failed to get settings" });
    }
  });

  // Update default theme setting (admin only)
  app.put("/api/admin/settings/default-theme", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const { defaultTheme } = req.body;
      
      if (defaultTheme && (defaultTheme === "light" || defaultTheme === "dark")) {
        await storage.setSetting("default_theme", defaultTheme);
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE_SETTINGS",
        meta: {
          entity: "default_theme",
          defaultTheme,
          adminId: req.userId
        },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Update default theme error:", error);
      res.status(500).json({ error: "Failed to update settings" });
    }
  });

  // Get default theme (public endpoint for initial app load)
  app.get("/api/settings/default-theme", async (req: Request, res: Response) => {
    try {
      const themeSetting = await storage.getSetting("default_theme");
      const defaultTheme = themeSetting?.value || "dark"; // Default to dark
      
      res.json({ defaultTheme });
    } catch (error: any) {
      console.error("Get default theme error:", error);
      res.status(500).json({ error: "Failed to get settings" });
    }
  });

  // Get chat widget location setting
  app.get("/api/admin/settings/chat-widget-location", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const widgetLocationSetting = await storage.getSetting("chat_widget_location");
      const chatWidgetLocation = widgetLocationSetting?.value || "all-pages"; // Default to all pages
      
      res.json({ chatWidgetLocation });
    } catch (error: any) {
      console.error("Get chat widget location error:", error);
      res.status(500).json({ error: "Failed to get settings" });
    }
  });

  // Update chat widget location setting (admin only)
  app.put("/api/admin/settings/chat-widget-location", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const { chatWidgetLocation } = req.body;
      
      if (chatWidgetLocation && (chatWidgetLocation === "homepage-only" || chatWidgetLocation === "all-pages")) {
        await storage.setSetting("chat_widget_location", chatWidgetLocation);
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE_SETTINGS",
        meta: {
          entity: "chat_widget_location",
          chatWidgetLocation,
          adminId: req.userId
        },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Update chat widget location error:", error);
      res.status(500).json({ error: "Failed to update settings" });
    }
  });

  // Get chat widget location (public endpoint for widget loading)
  app.get("/api/settings/chat-widget-location", async (req: Request, res: Response) => {
    try {
      const widgetLocationSetting = await storage.getSetting("chat_widget_location");
      const chatWidgetLocation = widgetLocationSetting?.value || "all-pages"; // Default to all pages
      
      res.json({ chatWidgetLocation });
    } catch (error: any) {
      console.error("Get chat widget location error:", error);
      res.status(500).json({ error: "Failed to get settings" });
    }
  });

  // Get subscriber keywords setting (admin only)
  app.get("/api/admin/settings/subscriber-keywords", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const keywordsSetting = await storage.getSetting("subscriber_keywords");
      
      // Default keywords
      const defaultKeywords = {
        subscribe: ["Subscribe"],
        unsubscribe: ["Unsubscribe"]
      };
      
      const keywords = keywordsSetting?.value 
        ? JSON.parse(keywordsSetting.value) 
        : defaultKeywords;
      
      res.json(keywords);
    } catch (error: any) {
      console.error("Get subscriber keywords error:", error);
      res.status(500).json({ error: "Failed to get settings" });
    }
  });

  // Update subscriber keywords setting (admin only)
  app.put("/api/admin/settings/subscriber-keywords", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const { subscribe, unsubscribe } = req.body;
      
      // Validate that both are arrays of non-empty strings
      if (!Array.isArray(subscribe) || !Array.isArray(unsubscribe)) {
        return res.status(400).json({ error: "Subscribe and unsubscribe must be arrays" });
      }
      
      // Filter out empty strings, trim, and ensure uniqueness (case-insensitive)
      const subscribeKeywords = Array.from(new Set(
        subscribe
          .filter((k: any) => typeof k === 'string' && k.trim().length > 0)
          .map((k: string) => k.trim())
      ));
      
      const unsubscribeKeywords = Array.from(new Set(
        unsubscribe
          .filter((k: any) => typeof k === 'string' && k.trim().length > 0)
          .map((k: string) => k.trim())
      ));
      
      // Ensure at least one keyword per type
      if (subscribeKeywords.length === 0 || unsubscribeKeywords.length === 0) {
        return res.status(400).json({ 
          error: "At least one subscribe and one unsubscribe keyword is required" 
        });
      }
      
      const keywordsData = {
        subscribe: subscribeKeywords,
        unsubscribe: unsubscribeKeywords
      };
      
      await storage.setSetting("subscriber_keywords", JSON.stringify(keywordsData));
      
      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE_SETTINGS",
        meta: {
          entity: "subscriber_keywords",
          keywords: keywordsData,
          adminId: req.userId
        },
      });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Update subscriber keywords error:", error);
      res.status(500).json({ error: "Failed to update settings" });
    }
  });

  // ============================================================================
  // USE CASES ROUTES
  // ============================================================================

  // Admin: Upload use case image
  app.post("/api/admin/use-cases/upload-image", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const { file } = req.body;

      if (!file) {
        return res.status(400).json({ error: "File data is required" });
      }

      // Parse base64 file
      const base64Data = file.split(',')[1] || file;
      const buffer = Buffer.from(base64Data, 'base64');
      const fileSizeMB = buffer.length / (1024 * 1024);

      // Check max 5MB for use case images
      if (fileSizeMB > 5) {
        return res.status(400).json({ 
          error: `File size (${fileSizeMB.toFixed(2)}MB) exceeds 5MB limit` 
        });
      }

      // Determine file extension from MIME type
      const mimeMatch = file.match(/^data:([^;]+);/);
      const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';
      
      const extensionMap: Record<string, string> = {
        'image/jpeg': 'jpg',
        'image/jpg': 'jpg',
        'image/png': 'png',
        'image/gif': 'gif',
        'image/webp': 'webp',
      };

      const extension = extensionMap[mimeType] || 'jpg';
      const uniqueId = crypto.randomBytes(8).toString('hex');
      const timestamp = Date.now();
      const fileName = `${timestamp}-${uniqueId}.${extension}`;
      
      // Create use-cases subdirectory
      const useCasesDir = path.join(UPLOADS_ROOT, 'use-cases');
      if (!fs.existsSync(useCasesDir)) {
        fs.mkdirSync(useCasesDir, { recursive: true });
      }

      const filePath = path.join(useCasesDir, fileName);
      fs.writeFileSync(filePath, buffer);

      console.log(`[Use Case Upload] Saved ${fileName} (${fileSizeMB.toFixed(2)}MB)`);

      // Return relative URL path for storage in database
      const relativeUrl = `/uploads/use-cases/${fileName}`;
      res.json({ 
        path: relativeUrl,
        fileName: fileName,
        fileSizeMB: fileSizeMB.toFixed(2)
      });
    } catch (error: any) {
      console.error("Use case image upload error:", error);
      res.status(500).json({ error: error.message || "Failed to upload image" });
    }
  });

  // Public: Get all published use cases
  app.get("/api/use-cases", async (req: Request, res: Response) => {
    try {
      const cases = await db.select().from(schema.useCases).where(eq(schema.useCases.published, true)).orderBy(schema.useCases.sortOrder, schema.useCases.id);
      res.json(cases);
    } catch (error: any) {
      console.error("Get use cases error:", error);
      res.status(500).json({ error: "Failed to fetch use cases" });
    }
  });

  // Admin: Get all use cases (including unpublished)
  app.get("/api/admin/use-cases", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const cases = await db.select().from(schema.useCases).orderBy(schema.useCases.sortOrder, schema.useCases.id);
      res.json(cases);
    } catch (error: any) {
      console.error("Get all use cases error:", error);
      res.status(500).json({ error: "Failed to fetch use cases" });
    }
  });

  // Admin: Create use case
  app.post("/api/admin/use-cases", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const [useCase] = await db.insert(schema.useCases).values(req.body).returning();
      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "CREATE",
        meta: { entity: "use_case", useCaseId: useCase.id, adminId: req.userId },
      });
      res.json(useCase);
    } catch (error: any) {
      console.error("Create use case error:", error);
      res.status(500).json({ error: "Failed to create use case" });
    }
  });

  // Admin: Update use case
  app.put("/api/admin/use-cases/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      const [updated] = await db.update(schema.useCases).set({ ...req.body, updatedAt: new Date() }).where(eq(schema.useCases.id, id)).returning();
      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE",
        meta: { entity: "use_case", useCaseId: id, adminId: req.userId },
      });
      res.json(updated);
    } catch (error: any) {
      console.error("Update use case error:", error);
      res.status(500).json({ error: "Failed to update use case" });
    }
  });

  // Admin: Delete use case
  app.delete("/api/admin/use-cases/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      await db.delete(schema.useCases).where(eq(schema.useCases.id, id));
      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "DELETE",
        meta: { entity: "use_case", useCaseId: id, adminId: req.userId },
      });
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete use case error:", error);
      res.status(500).json({ error: "Failed to delete use case" });
    }
  });

  // ============================================================================
  // HOMEPAGE FEATURES ROUTES
  // ============================================================================

  // Public: Get all published homepage features
  app.get("/api/homepage-features", async (req: Request, res: Response) => {
    try {
      const features = await db.select().from(schema.homepageFeatures).where(eq(schema.homepageFeatures.published, true)).orderBy(schema.homepageFeatures.sortOrder, schema.homepageFeatures.id);
      res.json(features);
    } catch (error: any) {
      console.error("Get homepage features error:", error);
      res.status(500).json({ error: "Failed to fetch homepage features" });
    }
  });

  // Admin: Get all homepage features (including unpublished)
  app.get("/api/admin/homepage-features", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const features = await db.select().from(schema.homepageFeatures).orderBy(schema.homepageFeatures.sortOrder, schema.homepageFeatures.id);
      res.json(features);
    } catch (error: any) {
      console.error("Get all homepage features error:", error);
      res.status(500).json({ error: "Failed to fetch homepage features" });
    }
  });

  // Admin: Create homepage feature
  app.post("/api/admin/homepage-features", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const [feature] = await db.insert(schema.homepageFeatures).values(req.body).returning();
      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "CREATE",
        meta: { entity: "homepage_feature", featureId: feature.id, adminId: req.userId },
      });
      res.json(feature);
    } catch (error: any) {
      console.error("Create homepage feature error:", error);
      res.status(500).json({ error: "Failed to create homepage feature" });
    }
  });

  // Admin: Update homepage feature
  app.put("/api/admin/homepage-features/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      const [updated] = await db.update(schema.homepageFeatures).set({ ...req.body, updatedAt: new Date() }).where(eq(schema.homepageFeatures.id, id)).returning();
      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE",
        meta: { entity: "homepage_feature", featureId: id, adminId: req.userId },
      });
      res.json(updated);
    } catch (error: any) {
      console.error("Update homepage feature error:", error);
      res.status(500).json({ error: "Failed to update homepage feature" });
    }
  });

  // Admin: Delete homepage feature
  app.delete("/api/admin/homepage-features/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      await db.delete(schema.homepageFeatures).where(eq(schema.homepageFeatures.id, id));
      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "DELETE",
        meta: { entity: "homepage_feature", featureId: id, adminId: req.userId },
      });
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete homepage feature error:", error);
      res.status(500).json({ error: "Failed to delete homepage feature" });
    }
  });

  // ============================================================================
  // TERMS & CONDITIONS ROUTES
  // ============================================================================

  // Public: Get all active terms documents
  app.get("/api/terms", async (req: Request, res: Response) => {
    try {
      const terms = await storage.getActiveTermsDocuments();
      res.json(terms);
    } catch (error: any) {
      console.error("Get terms error:", error);
      res.status(500).json({ error: "Failed to fetch terms" });
    }
  });

  // Public: Get active terms document by type
  app.get("/api/terms/:type", async (req: Request, res: Response) => {
    try {
      const { type } = req.params;
      const terms = await storage.getTermsDocumentByType(type);
      
      if (!terms) {
        return res.status(404).json({ error: "Terms document not found" });
      }

      res.json(terms);
    } catch (error: any) {
      console.error("Get terms by type error:", error);
      res.status(500).json({ error: "Failed to fetch terms" });
    }
  });

  // Admin: Get all terms documents (including inactive)
  app.get("/api/admin/terms", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const terms = await db.select().from(schema.termsDocuments).orderBy(desc(schema.termsDocuments.createdAt));
      res.json(terms);
    } catch (error: any) {
      console.error("Get all terms error:", error);
      res.status(500).json({ error: "Failed to fetch terms" });
    }
  });

  // Admin: Create new terms document
  app.post("/api/admin/terms", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const validation = schema.insertTermsDocumentSchema.safeParse(req.body);
      if (!validation.success) {
        return res.status(400).json({ error: validation.error.errors });
      }

      const document = await storage.createTermsDocument(validation.data);

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "CREATE_TERMS",
        meta: {
          entity: "terms_documents",
          documentId: document.id,
          type: document.type,
          version: document.version,
        },
      });

      res.json(document);
    } catch (error: any) {
      console.error("Create terms error:", error);
      res.status(500).json({ error: "Failed to create terms document" });
    }
  });

  // Admin: Update terms document (only editable fields)
  app.put("/api/admin/terms/:id", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      
      const updateSchema = z.object({
        title: z.string().min(1).optional(),
        content: z.string().min(1).optional(),
        version: z.string().min(1).optional(),
      });

      const validation = updateSchema.safeParse(req.body);
      if (!validation.success) {
        return res.status(400).json({ error: validation.error.errors });
      }

      const document = await storage.updateTermsDocument(id, validation.data);

      if (!document) {
        return res.status(404).json({ error: "Terms document not found" });
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "UPDATE_TERMS",
        meta: {
          entity: "terms_documents",
          documentId: id,
          updates: Object.keys(validation.data),
        },
      });

      res.json(document);
    } catch (error: any) {
      console.error("Update terms error:", error);
      res.status(500).json({ error: "Failed to update terms document" });
    }
  });

  // Admin: Set active terms document (deactivates others of same type)
  app.post("/api/admin/terms/:id/activate", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      const document = await storage.setActiveTermsDocument(id);

      if (!document) {
        return res.status(404).json({ error: "Terms document not found" });
      }

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "ACTIVATE_TERMS",
        meta: {
          entity: "terms_documents",
          documentId: id,
          type: document.type,
          version: document.version,
        },
      });

      res.json(document);
    } catch (error: any) {
      console.error("Activate terms error:", error);
      res.status(500).json({ error: "Failed to activate terms document" });
    }
  });

  // ============================================================================
  // SUBSCRIPTION MANAGEMENT ROUTES
  // ============================================================================

  // Admin: Cancel user subscription
  app.post("/api/admin/users/:id/cancel-subscription", requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
      const userId = parseInt(req.params.id);
      
      const subscription = await storage.getActiveSubscriptionForUser(userId);
      if (!subscription) {
        return res.status(404).json({ error: "No active subscription found" });
      }

      await storage.updateSubscription(subscription.id, { status: "CANCELLED" });

      await storage.createAuditLog({
        actorUserId: req.userId!,
        action: "CANCEL_USER_SUBSCRIPTION",
        meta: {
          entity: "subscription",
          entityId: subscription.id,
          userId,
          planId: subscription.planId,
        },
      });

      res.json({ message: "Subscription cancelled successfully" });
    } catch (error: any) {
      console.error("Cancel subscription error:", error);
      res.status(500).json({ error: "Failed to cancel subscription" });
    }
  });

  // Cleanup: Removed duplicate delete route (previously at line 11357)
  
  // User: Cancel own subscription
  app.post("/api/me/cancel-subscription", requireAuth, requireOwner, async (req: AuthRequest, res: Response) => {
    try {
      const effectiveUserId = getEffectiveUserId(req);
      const subscription = await storage.getActiveSubscriptionForUser(effectiveUserId);
      if (!subscription) {
        return res.status(404).json({ error: "No active subscription found" });
      }

      await storage.updateSubscription(subscription.id, { status: "CANCELLED" });

      await storage.createAuditLog({
        actorUserId: req.userId!, // Real admin ID for accountability
        action: "CANCEL_OWN_SUBSCRIPTION",
        meta: {
          entity: "subscription",
          entityId: subscription.id,
          planId: subscription.planId,
          targetUserId: effectiveUserId, // Track which user was affected
          impersonated: req.impersonatedUser ? true : false,
        },
      });

      res.json({ message: "Subscription cancelled successfully" });
    } catch (error: any) {
      console.error("Cancel subscription error:", error);
      res.status(500).json({ error: "Failed to cancel subscription" });
    }
  });

  // User: Reset password
  app.post("/api/me/reset-password", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      // Reset the caller's own password (or the impersonated user's), never the
      // owner's tenant account when an agent is signed in.
      const effectiveUserId = req.impersonatedUser?.id || req.userId!;
      
      const validation = z.object({
        newPassword: z.string().min(6, "Password must be at least 6 characters"),
      }).safeParse(req.body);

      if (!validation.success) {
        return res.status(400).json({ error: validation.error.errors[0].message });
      }

      const { newPassword } = validation.data;
      const passwordHash = await hashPassword(newPassword);

      await storage.updateUser(effectiveUserId, { passwordHash });

      await storage.createAuditLog({
        actorUserId: req.userId!, // Real admin ID for accountability
        action: "RESET_PASSWORD",
        meta: {
          entity: "user",
          targetUserId: effectiveUserId, // Track which user's password was reset
          impersonated: req.impersonatedUser ? true : false,
        },
      });

      res.json({ message: "Password reset successfully" });
    } catch (error: any) {
      console.error("Reset password error:", error);
      res.status(500).json({ error: "Failed to reset password" });
    }
  });

  // White-label REST API: API key management + /api/v1/messages/send.
  registerApiV1Routes(app);

  // WHAPI Inbox: webhook receiver + conversation APIs.
  registerInboxRoutes(app);

  // Stage 3 — tenant-shared canned responses for the inbox composer.
  registerQuickReplyRoutes(app);

  // Stage 3 — local CRM labels (catalog + per-conversation application).
  registerLabelRoutes(app);

  // Stage 3 — read-only CRM contact directory.
  registerChatContactRoutes(app);

  // Team management: owner-scoped agent (sub-user) CRUD.
  registerAgentRoutes(app);

  // Departments: owner-scoped routing buckets + agent assignment.
  registerDepartmentRoutes(app);

  // Branches: optional routing layer above departments.
  registerBranchRoutes(app);

  // WhatsApp group management: list/create/rename/participants/leave.
  registerGroupRoutes(app);

  // Plan-gated WhatsApp Channels (newsletters): list/publish/track polls.
  registerNewsletterRoutes(app);
}
