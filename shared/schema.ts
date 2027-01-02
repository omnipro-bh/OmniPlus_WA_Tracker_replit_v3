import { sql } from "drizzle-orm";
import { pgTable, text, varchar, integer, timestamp, jsonb, pgEnum, boolean, uniqueIndex, index, serial, type AnyPgColumn } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { z } from "zod";

// Enums
export const userRoleEnum = pgEnum("user_role", ["user", "admin", "agent"]);
export const userStatusEnum = pgEnum("user_status", ["active", "suspended", "expired", "banned"]);
export const channelStatusEnum = pgEnum("channel_status", ["PENDING", "ACTIVE", "PAUSED"]);
export const authStatusEnum = pgEnum("auth_status", ["PENDING", "AUTHORIZED"]);
export const providerEnum = pgEnum("provider", ["whapi", "waia"]);
export const subscriptionStatusEnum = pgEnum("subscription_status", ["PENDING", "ACTIVE", "EXPIRED", "CANCELLED", "PENDING_OFFLINE", "REJECTED_OFFLINE"]);
export const durationTypeEnum = pgEnum("duration_type", ["MONTHLY", "QUARTERLY", "SEMI_ANNUAL", "ANNUAL"]);
export const billingPeriodEnum = pgEnum("billing_period", ["MONTHLY", "QUARTERLY", "SEMI_ANNUAL", "ANNUAL"]);
export const requestTypeEnum = pgEnum("request_type", ["PAID", "REQUEST_QUOTE", "BOOK_DEMO"]);
export const offlinePaymentStatusEnum = pgEnum("offline_payment_status", ["PENDING", "APPROVED", "REJECTED"]);
export const offlinePaymentTypeEnum = pgEnum("offline_payment_type", ["OFFLINE_PAYMENT", "FREE_TRIAL"]);
export const jobTypeEnum = pgEnum("job_type", ["SINGLE", "BULK"]);
export const jobStatusEnum = pgEnum("job_status", ["QUEUED", "PROCESSING", "PENDING", "SENT", "DELIVERED", "READ", "FAILED", "PARTIAL", "COMPLETED", "PAUSED"]);
export const messageStatusEnum = pgEnum("message_status", ["QUEUED", "PENDING", "SENT", "DELIVERED", "READ", "FAILED", "REPLIED"]);
export const balanceTransactionTypeEnum = pgEnum("balance_transaction_type", ["topup", "allocate", "refund", "sync", "adjustment"]);
export const channelDaysSourceEnum = pgEnum("channel_days_source", ["ADMIN_MANUAL", "PAYPAL", "OFFLINE", "MIGRATION"]);
export const workflowExecutionStatusEnum = pgEnum("workflow_execution_status", ["SUCCESS", "ERROR"]);
export const incomingMessageTypeEnum = pgEnum("incoming_message_type", ["text", "button_reply", "other"]);
export const lastReplyTypeEnum = pgEnum("last_reply_type", ["text", "buttons_reply", "list_reply", "other"]);
export const chatDirectionEnum = pgEnum("chat_direction", ["in", "out"]);
export const planRequestStatusEnum = pgEnum("plan_request_status", ["PENDING", "REVIEWED", "CONTACTED", "CONVERTED", "REJECTED"]);
export const bulkLogLevelEnum = pgEnum("bulk_log_level", ["info", "warn", "error"]);
export const bulkLogCategoryEnum = pgEnum("bulk_log_category", ["send", "webhook", "status", "reply", "error"]);
export const planTypeEnum = pgEnum("plan_type", ["PUBLIC", "CUSTOM"]);
export const couponStatusEnum = pgEnum("coupon_status", ["ACTIVE", "EXPIRED", "DISABLED"]);
export const ledgerTransactionTypeEnum = pgEnum("ledger_transaction_type", ["PAYMENT_IN", "PAYMENT_IN_OFFLINE", "DAYS_GRANTED", "DAYS_REFUND", "ADJUSTMENT"]);
export const outgoingMessageTypeEnum = pgEnum("outgoing_message_type", ["text", "text_buttons", "image_buttons", "video_buttons", "document"]);
export const subscriberStatusEnum = pgEnum("subscriber_status", ["subscribed", "unsubscribed"]);
export const bookingStatusEnum = pgEnum("booking_status", ["pending", "confirmed", "cancelled", "completed", "no_show"]);
export const bookingCustomFieldTypeEnum = pgEnum("booking_custom_field_type", ["text", "number", "date", "boolean", "select", "calculation"]);
export const bookingCalculationOperationEnum = pgEnum("booking_calculation_operation", ["add", "subtract", "multiply", "divide"]);
export const labelLogOperationEnum = pgEnum("label_log_operation", ["sync", "create", "assign", "remove"]);
export const labelLogStatusEnum = pgEnum("label_log_status", ["success", "error"]);
export const chatScopeEnum = pgEnum("chat_scope", ["assigned", "department", "branch", "all"]);

// Booking custom fields — per-user limit (default 5, admin-overridable up to 10)
export const CUSTOM_FIELDS_DEFAULT_LIMIT = 5;
export const CUSTOM_FIELDS_MAX_LIMIT = 10;

// Users table
export const users = pgTable("users", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: userRoleEnum("role").notNull().default("user"),
  // Sub-user linkage: null = top-level account (owner); set = agent linked to
  // the owner's account. Agents share the owner's data via effectiveUserId().
  parentUserId: integer("parent_user_id"),
  // Bumped on every login so a previously issued JWT becomes invalid (single
  // active session per user).
  sessionVersion: integer("session_version").notNull().default(0),
  daysBalance: integer("days_balance").notNull().default(0), // DEPRECATED: Use channel_days_ledger instead
  status: userStatusEnum("status").notNull().default("active"),
  whapiToken: text("whapi_token"), // Per-user WHAPI token if needed
  bulkWebhookToken: text("bulk_webhook_token").notNull().default(sql`gen_random_uuid()::text`),
  phonebookLimit: integer("phonebook_limit"), // Per-user override for phonebook contact limit (null = use plan limit)
  customFieldsLimit: integer("custom_fields_limit"), // Per-user override for booking custom fields (null = default 5, max 10)
  // Label management settings (admin-controlled per-user override)
  labelManagementAllowed: boolean("label_management_allowed").notNull().default(true), // Admin can disable for specific users
  contactExportAllowed: boolean("contact_export_allowed").notNull().default(true), // Admin can disable contact export for specific users
  safetyMeterAllowed: boolean("safety_meter_allowed").notNull().default(false), // Admin override to enable Safety Meter for specific users
  features: jsonb("features"), // Per-user feature override map, e.g. { "coexistence": true/false } (null = inherit plan)
  // Page Access overrides written by Admin → User Details & Overrides. Layered on
  // top of the plan matrix and the legacy subscription map; null = inherit.
  // User-level (not subscription-level) so accounts without an active
  // subscription — admins included — can still be restricted.
  pageAccessOverrides: jsonb("page_access_overrides"),
  chatbotLabelId: text("chatbot_label_id"), // WHAPI label ID for "Chatbot" label
  chatbotLabelName: text("chatbot_label_name").notNull().default("Chatbot"),
  inquiryLabelId: text("inquiry_label_id"), // WHAPI label ID for "Inquiries" label
  inquiryLabelName: text("inquiry_label_name").notNull().default("Inquiries"),
  // Agent's department (Stage 2 CRM). null = unassigned. Set by the owner in
  // Settings → Team → Departments; deleting the department clears this (handled
  // in the delete route, since this is a plain id to avoid a users↔departments
  // circular FK).
  departmentId: integer("department_id"),
  // Agent's branch (optional routing layer). Deleting the branch clears this.
  // Annotated return breaks the users ↔ branches type-inference cycle.
  branchId: integer("branch_id").references((): AnyPgColumn => branches.id, { onDelete: "set null" }),
  // Agent channel access. JSON array of channel ids; null or [] = all channels.
  channelIds: jsonb("channel_ids"),
  // Agent chat visibility scope. Owners/admins always see all chats; agents
  // default to their directly assigned chats.
  chatScope: chatScopeEnum("chat_scope").notNull().default("assigned"),
  // Per-user badge color (hex, e.g. "#E0F2FE"). Null = a deterministic pastel is
  // derived from the user id at render time. Set by the admin / owner via a
  // color picker; used for the initials avatar in the Inbox.
  color: text("color"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const usersRelations = relations(users, ({ many, one }) => ({
  subscriptions: many(subscriptions),
  channels: many(channels),
  templates: many(templates),
  jobs: many(jobs),
  workflows: many(workflows),
  offlinePayments: many(offlinePayments),
  auditLogs: many(auditLogs),
  phonebooks: many(phonebooks),
  mediaUploads: many(mediaUploads),
  subscribers: many(subscribers),
  apiKeys: many(apiKeys),
  chatMessages: many(chatMessages),
  parent: one(users, {
    fields: [users.parentUserId],
    references: [users.id],
    relationName: "parentUser",
  }),
  agents: many(users, { relationName: "parentUser" }),
}));

// Branches (optional routing layer above departments): channel-scoped buckets
// owned by a tenant. Branch count is gated by `plans.branchLimit` (0 = disabled).
export const branches = pgTable("branches", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  // Channel scope. null = applies to all of the owner's channels.
  channelId: integer("channel_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  ownerNameIdx: uniqueIndex("branches_owner_name_idx").on(table.userId, table.name),
}));

// Departments (Stage 2 CRM): the owner's routing buckets. Agents belong to one
// department; chats are routed to a department. Department count is gated by
// `plans.departmentLimit` (0 = disabled).
export const departments = pgTable("departments", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  // Optional parent branch. Deleting the branch keeps the department (unscoped).
  branchId: integer("branch_id").references(() => branches.id, { onDelete: "set null" }),
  // Channel scope. null = applies to all of the owner's channels.
  channelId: integer("channel_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  ownerNameIdx: uniqueIndex("departments_owner_name_idx").on(table.userId, table.name),
}));

// White-label REST API keys. Only the SHA-256 hash is stored; `keyPrefix` and
// `lastFour` exist so the UI can show a masked identifier after creation.
export const apiKeys = pgTable("api_keys", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  key: text("key").notNull(), // SHA-256 hex of the raw key
  keyPrefix: text("key_prefix").notNull(), // e.g. "omni_live_ab12"
  lastFour: text("last_four").notNull(), // e.g. "9f3c"
  name: text("name").notNull(),
  lastUsedAt: timestamp("last_used_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  keyIdx: uniqueIndex("api_keys_key_idx").on(table.key),
  userIdx: index("api_keys_user_idx").on(table.userId),
}));

export const apiKeysRelations = relations(apiKeys, ({ one }) => ({
  user: one(users, {
    fields: [apiKeys.userId],
    references: [users.id],
  }),
}));

// Plans table
export const plans = pgTable("plans", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  type: planTypeEnum("type").notNull().default("PUBLIC"), // PUBLIC or CUSTOM
  name: text("name").notNull(),
  currency: text("currency").notNull().default("USD"), // PayPal currency (always USD)
  price: integer("price"), // PayPal price in cents (USD), nullable for Quote/Demo/Custom
  displayCurrency: text("display_currency"), // Currency to display on pricing page (e.g., "BHD")
  displayPrice: integer("display_price"), // Price to display on pricing page in cents (e.g., BHD)
  billingPeriod: billingPeriodEnum("billing_period").notNull().default("MONTHLY"),
  requestType: requestTypeEnum("request_type").notNull().default("PAID"),
  paypalPlanId: text("paypal_plan_id"), // Optional PayPal plan ID for subscriptions
  daysGranted: integer("days_granted").notNull().default(30), // Days to add on subscription
  paymentMethods: jsonb("payment_methods").notNull().default(["paypal", "offline"]), // ["paypal", "offline", "both"]
  published: boolean("published").notNull().default(false), // Visible to authenticated users
  publishedOnHomepage: boolean("published_on_homepage").notNull().default(false), // Visible on landing page
  sortOrder: integer("sort_order").notNull().default(0),
  // Limits (-1 = unlimited)
  dailyMessagesLimit: integer("daily_messages_limit").notNull().default(-1),
  bulkMessagesLimit: integer("bulk_messages_limit").notNull().default(-1),
  channelsLimit: integer("channels_limit").notNull().default(1),
  // Which channel types this plan may create: ["whapi"], ["waia"] or both.
  // Missing/empty is treated as ["whapi"] (the original transport).
  allowedChannelTypes: jsonb("allowed_channel_types").notNull().default(["whapi"]),
  // White-label REST API (/api/v1/messages/send).
  apiAccess: boolean("api_access").notNull().default(false),
  // Unified Inbox + team (sub-users) gating.
  inboxAccess: boolean("inbox_access").notNull().default(false),
  agentLimit: integer("agent_limit").notNull().default(0),
  departmentLimit: integer("department_limit").notNull().default(0),
  branchLimit: integer("branch_limit").notNull().default(0),
  chatbotsLimit: integer("chatbots_limit").notNull().default(-1),
  phonebookLimit: integer("phonebook_limit").notNull().default(-1), // Max contacts per phonebook (-1 = unlimited)
  captureSequenceLimit: integer("capture_sequence_limit").notNull().default(-1), // Max capture sequences user can create (-1 = unlimited)
  // File Upload Limits (in MB)
  maxImageSizeMB: integer("max_image_size_mb").notNull().default(5), // Default 5MB (WhatsApp limit: 5MB)
  maxVideoSizeMB: integer("max_video_size_mb").notNull().default(16), // Default 16MB (WhatsApp limit: 16MB)
  maxDocumentSizeMB: integer("max_document_size_mb").notNull().default(10), // Default 10MB (WhatsApp limit: 100MB)
  // Page Access (checkbox matrix)
  pageAccess: jsonb("page_access").notNull().default({
    dashboard: true,
    channels: false,
    send: false,
    templates: false,
    workflows: false,
    chatbot: false,
    outbox: false,
    logs: false,
    bulkLogs: false,
    pricing: true,
    balances: false,
    whapiSettings: false,
    phonebooks: false,
    subscribers: false,
    captureList: false,
    bookingScheduler: false,
  }),
  labelManagementEnabled: boolean("label_management_enabled").notNull().default(false), // Enable auto-labeling feature for this plan
  contactExportEnabled: boolean("contact_export_enabled").notNull().default(false), // Enable contact export from WHAPI for this plan
  // WhatsApp Channels (newsletters) gating: list/manage followed channels,
  // publish posts and read poll results. Off by default.
  newsletterAccess: boolean("newsletter_access").notNull().default(false),
  // Bulk actions (multi-recipient send / broadcast workflows).
  bulkActions: boolean("bulk_actions").notNull().default(false),
  // Chatbot-to-human handover in the inbox.
  chatbotHandover: boolean("chatbot_handover").notNull().default(false),
  // Unified max media upload size in MB (-1 = unlimited). Supersedes the legacy
  // per-type maxImageSizeMB / maxVideoSizeMB / maxDocumentSizeMB when set >= 0.
  mediaUploadLimit: integer("media_upload_limit").notNull().default(-1),
  // Max number of workflows a user may create (-1 = unlimited).
  workflowLimit: integer("workflow_limit").notNull().default(-1),
  // AI Studio (knowledge / scenarios / KPIs) gating.
  aiStudioAccess: boolean("ai_studio_access").notNull().default(false),
  features: jsonb("features").notNull().default([]), // Array of feature strings (marketing bullets)
  featureFlags: jsonb("feature_flags").notNull().default({
    coexistence: false,
    r2_storage: false,
    unified_inbox: false,
  }), // Machine-readable feature flags (gating), separate from the marketing `features` list
  // Pricing Controls
  quarterlyDiscountPercent: integer("quarterly_discount_percent").notNull().default(0), // 0-100
  semiAnnualDiscountPercent: integer("semi_annual_discount_percent").notNull().default(5), // 0-100
  annualDiscountPercent: integer("annual_discount_percent").notNull().default(10), // 0-100
  enabledBillingPeriods: jsonb("enabled_billing_periods").notNull().default(["MONTHLY", "SEMI_ANNUAL", "ANNUAL"]), // Which billing periods to show
  isPopular: boolean("is_popular").notNull().default(false), // Show POPULAR badge
  safetyMeterEnabled: boolean("safety_meter_enabled").notNull().default(false), // Enable WhatsApp Safety Meter feature
  freeTrialEnabled: boolean("free_trial_enabled").notNull().default(false), // Enable free trial option
  freeTrialDays: integer("free_trial_days").notNull().default(7), // Number of days for free trial
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const plansRelations = relations(plans, ({ many }) => ({
  subscriptions: many(subscriptions),
  offlinePayments: many(offlinePayments),
}));

// Forward declare coupons table for reference
export const coupons = pgTable("coupons", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  code: text("code").notNull().unique(),
  discountPercent: integer("discount_percent").notNull(), // 0-100
  maxUses: integer("max_uses"), // null = unlimited
  usedCount: integer("used_count").notNull().default(0),
  expiresAt: timestamp("expires_at"),
  status: couponStatusEnum("status").notNull().default("ACTIVE"),
  planScope: text("plan_scope"), // ALL, SPECIFIC, USER_SPECIFIC
  allowedPlanIds: jsonb("allowed_plan_ids"), // Array of plan IDs if SPECIFIC
  allowedUserIds: jsonb("allowed_user_ids"), // Array of user IDs if USER_SPECIFIC
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Subscriptions table
export const subscriptions = pgTable("subscriptions", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  planId: integer("plan_id").notNull().references(() => plans.id, { onDelete: "restrict" }),
  channelId: integer("channel_id").references(() => channels.id, { onDelete: "set null" }), // Which channel this subscription is for
  couponId: integer("coupon_id").references(() => coupons.id, { onDelete: "set null" }), // Applied coupon
  status: subscriptionStatusEnum("status").notNull().default("PENDING"),
  requestType: requestTypeEnum("request_type"), // Per-user override
  daysBalance: integer("days_balance").notNull().default(0), // Days balance for this subscription
  startDate: timestamp("start_date"),
  endDate: timestamp("end_date"),
  durationType: durationTypeEnum("duration_type").notNull(),
  provider: text("provider").notNull().default("DIRECT"), // DIRECT, PAYPAL, OFFLINE
  transactionId: text("transaction_id"),
  termsVersion: text("terms_version"), // Which T&C version was accepted
  agreedAt: timestamp("agreed_at"), // When user agreed to T&C
  // Per-user overrides (DO NOT mutate the plan) - Individual columns for type safety
  dailyMessagesLimit: integer("daily_messages_limit_override"), // null = use plan default
  bulkMessagesLimit: integer("bulk_messages_limit_override"), // null = use plan default
  channelsLimit: integer("channels_limit_override"), // null = use plan default
  chatbotsLimit: integer("chatbots_limit_override"), // null = use plan default
  phonebookLimit: integer("phonebook_limit_override"), // null = use plan default
  captureSequenceLimit: integer("capture_sequence_limit_override"), // null = use plan default
  pageAccess: jsonb("page_access_override"), // null = use plan default, object = override specific pages
  // Auto-extend settings
  autoExtendEnabled: boolean("auto_extend_enabled").notNull().default(false), // Auto-add 1 day daily from main balance
  skipFriday: boolean("skip_friday").notNull().default(false), // Skip auto-extend on Fridays
  skipSaturday: boolean("skip_saturday").notNull().default(false), // Skip auto-extend on Saturdays
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const subscriptionsRelations = relations(subscriptions, ({ one }) => ({
  user: one(users, {
    fields: [subscriptions.userId],
    references: [users.id],
  }),
  plan: one(plans, {
    fields: [subscriptions.planId],
    references: [plans.id],
  }),
  channel: one(channels, {
    fields: [subscriptions.channelId],
    references: [channels.id],
  }),
  coupon: one(coupons, {
    fields: [subscriptions.couponId],
    references: [coupons.id],
  }),
}));

// Offline Payments table
export const offlinePayments = pgTable("offline_payments", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  planId: integer("plan_id").notNull().references(() => plans.id, { onDelete: "restrict" }),
  type: offlinePaymentTypeEnum("type").notNull().default("OFFLINE_PAYMENT"), // OFFLINE_PAYMENT or FREE_TRIAL
  amount: integer("amount").notNull(), // Amount in cents
  currency: text("currency").notNull().default("USD"),
  reference: text("reference"),
  proofUrl: text("proof_url"),
  couponCode: text("coupon_code"), // Coupon code if applied (stored for reference)
  status: offlinePaymentStatusEnum("status").notNull().default("PENDING"),
  requestType: requestTypeEnum("request_type"), // Request type (PAID, REQUEST_QUOTE, BOOK_DEMO)
  metadata: jsonb("metadata"), // Additional data for quote/demo requests (name, email, phone, company, message, etc.)
  termsVersion: text("terms_version"), // Which T&C version was accepted
  approvedBy: integer("approved_by").references(() => users.id, { onDelete: "set null" }),
  approvedAt: timestamp("approved_at"),
  rejectedBy: integer("rejected_by").references(() => users.id, { onDelete: "set null" }),
  rejectedAt: timestamp("rejected_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const offlinePaymentsRelations = relations(offlinePayments, ({ one }) => ({
  user: one(users, {
    fields: [offlinePayments.userId],
    references: [users.id],
  }),
  plan: one(plans, {
    fields: [offlinePayments.planId],
    references: [plans.id],
  }),
}));

// Plan Requests table (for REQUEST_QUOTE and BOOK_DEMO)
export const planRequests = pgTable("plan_requests", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  planId: integer("plan_id").notNull().references(() => plans.id, { onDelete: "restrict" }),
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  businessEmail: text("business_email").notNull(),
  message: text("message").notNull(),
  requestedDate: timestamp("requested_date"), // For BOOK_DEMO only
  status: planRequestStatusEnum("status").notNull().default("PENDING"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const planRequestsRelations = relations(planRequests, ({ one }) => ({
  plan: one(plans, {
    fields: [planRequests.planId],
    references: [plans.id],
  }),
}));

// User Custom Plans table (assigns custom plans to specific users)
export const userCustomPlans = pgTable("user_custom_plans", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  planId: integer("plan_id").notNull().references(() => plans.id, { onDelete: "cascade" }),
  assignedBy: integer("assigned_by").references(() => users.id, { onDelete: "set null" }), // Admin who assigned
  assignedAt: timestamp("assigned_at").notNull().defaultNow(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const userCustomPlansRelations = relations(userCustomPlans, ({ one }) => ({
  user: one(users, {
    fields: [userCustomPlans.userId],
    references: [users.id],
  }),
  plan: one(plans, {
    fields: [userCustomPlans.planId],
    references: [plans.id],
  }),
}));

// Terms Documents table (stores T&C documents with versioning)
export const termsDocuments = pgTable("terms_documents", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  type: text("type").notNull(), // MAIN, PRIVACY, BUTTON_FUNCTIONALITY
  version: text("version").notNull(), // e.g., "1.0", "1.1"
  title: text("title").notNull(),
  content: text("content").notNull(), // Full T&C content
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Ledger table (tracks all financial transactions)
export const ledger = pgTable("ledger", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  subscriptionId: integer("subscription_id").references(() => subscriptions.id, { onDelete: "cascade" }),
  channelId: integer("channel_id").references(() => channels.id, { onDelete: "cascade" }),
  transactionType: ledgerTransactionTypeEnum("transaction_type").notNull(),
  amount: integer("amount").notNull(), // Amount in cents (positive or negative)
  currency: text("currency").notNull().default("USD"),
  days: integer("days"), // Days granted/refunded if applicable
  description: text("description"),
  providerTxnId: text("provider_txn_id"), // PayPal transaction ID, etc.
  metadata: jsonb("metadata"), // Additional transaction data
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }), // Admin who created this entry
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const ledgerRelations = relations(ledger, ({ one }) => ({
  user: one(users, {
    fields: [ledger.userId],
    references: [users.id],
  }),
  subscription: one(subscriptions, {
    fields: [ledger.subscriptionId],
    references: [subscriptions.id],
  }),
  channel: one(channels, {
    fields: [ledger.channelId],
    references: [channels.id],
  }),
}));

// Webhook Events table for idempotency tracking
export const webhookEvents = pgTable("webhook_events", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  provider: text("provider").notNull(), // paypal, stripe, etc.
  eventId: text("event_id").notNull(), // PayPal webhook event ID
  eventType: text("event_type").notNull(), // PAYMENT.CAPTURE.COMPLETED, etc.
  payload: jsonb("payload").notNull(), // Full webhook payload
  processed: boolean("processed").notNull().default(false),
  processedAt: timestamp("processed_at"),
  error: text("error"), // Error message if processing failed
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  providerEventIdx: uniqueIndex("webhook_events_provider_event_idx").on(table.provider, table.eventId),
}));

// Coupons Relations
export const couponsRelations = relations(coupons, ({ many }) => ({
  subscriptions: many(subscriptions),
}));

// Channels table
export const channels = pgTable("channels", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  phone: text("phone").notNull(),
  provider: providerEnum("provider").notNull().default("whapi"),
  status: channelStatusEnum("status").notNull().default("PENDING"), // Channel activation status (pending = not extended yet)
  authStatus: authStatusEnum("auth_status").notNull().default("PENDING"), // WhatsApp QR authorization status
  whapiChannelId: text("whapi_channel_id"), // WHAPI channel ID (from WHAPI response.id)
  whapiChannelToken: text("whapi_channel_token"), // Token for channel-specific operations (QR, messages)
  whapiStatus: text("whapi_status"), // WHAPI channel status from API response
  stopped: boolean("stopped").default(false), // WHAPI channel stopped status
  creationTS: timestamp("creation_ts"), // WHAPI channel creation timestamp
  activeTill: timestamp("active_till"), // WHAPI channel active until timestamp
  activeFrom: timestamp("active_from"), // When channel was activated/extended
  expiresAt: timestamp("expires_at"), // When channel expires (activeFrom + days * 24h)
  daysRemaining: integer("days_remaining").notNull().default(0), // Calculated from ledger entries
  lastExtendedAt: timestamp("last_extended_at"), // Last time days were added
  waiaOnboardingLinkId: text("waia_onboarding_link_id"), // WAIA onboarding link public id (onb_…)
  waiaConnectionId: text("waia_connection_id"), // WAIA connection id (conn_…) for this channel
  waiaPhoneNumberId: text("waia_phone_number_id"), // Meta phone_number_id from GET /v1/connections/{id}
  waiaDisplayPhone: text("waia_display_phone"), // Display phone from GET /v1/connections/{id}
  waiaStatus: text("waia_status"), // CONNECTING | CONNECTED | DISCONNECTED
  waiaConnectedAt: timestamp("waia_connected_at"), // When connection.created arrived
  // Raw upstream failure text for this channel (e.g. a provider billing/trial
  // block). Admin-only: never serialized for end users, who get a neutral
  // "contact your administrator" message instead.
  lastError: text("last_error"),
  // Poll tracking is a paid gateway feature on the linked WhatsApp account.
  // Starts optimistic, flips to false when the gateway rejects a tracking call
  // for plan reasons so the UI stops offering it.
  newsletterTrackingAvailable: boolean("newsletter_tracking_available")
    .notNull()
    .default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const channelsRelations = relations(channels, ({ one, many }) => ({
  user: one(users, {
    fields: [channels.userId],
    references: [users.id],
  }),
  jobs: many(jobs),
  daysLedger: many(channelDaysLedger),
  chatMessages: many(chatMessages),
}));

// Templates table
export const templates = pgTable("templates", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  messageType: outgoingMessageTypeEnum("message_type").notNull().default("text_buttons"),
  header: text("header"),
  body: text("body").notNull(),
  footer: text("footer"),
  buttons: jsonb("buttons").notNull().default([]), // Array of button objects: [{ text, type, value, id }]
  mediaUploadId: integer("media_upload_id").references(() => mediaUploads.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const templatesRelations = relations(templates, ({ one }) => ({
  user: one(users, {
    fields: [templates.userId],
    references: [users.id],
  }),
  mediaUpload: one(mediaUploads, {
    fields: [templates.mediaUploadId],
    references: [mediaUploads.id],
  }),
}));

// WAIA (Meta) message templates — per-WABA, submitted for approval to WAIA.
export const waiaTemplates = pgTable("waia_templates", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  channelId: integer("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
  connectionId: text("connection_id"), // WAIA conn_… this template belongs to
  name: text("name").notNull(), // Meta template name (slug)
  language: text("language").notNull().default("en"),
  category: text("category").notNull().default("UTILITY"), // UTILITY | MARKETING
  header: jsonb("header"), // { format: "TEXT", text, example? } (text header only for MVP)
  body: text("body").notNull(), // contains {{1}}, {{2}} placeholders
  bodyExamples: jsonb("body_examples").notNull().default([]), // sample values for body variables
  footer: text("footer"),
  buttons: jsonb("buttons").notNull().default([]), // [{ type, text, url?, example?, phoneNumber? }]
  waiaTemplateId: text("waia_template_id"), // tpl_… from WAIA
  status: text("status").notNull().default("PENDING"), // PENDING | APPROVED | REJECTED | PAUSED | DISABLED | DELETED
  rejectionReason: text("rejection_reason"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const waiaTemplatesRelations = relations(waiaTemplates, ({ one }) => ({
  user: one(users, { fields: [waiaTemplates.userId], references: [users.id] }),
  channel: one(channels, { fields: [waiaTemplates.channelId], references: [channels.id] }),
}));

// Jobs table
export const jobs = pgTable("jobs", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  channelId: integer("channel_id").references(() => channels.id, { onDelete: "set null" }),
  type: jobTypeEnum("type").notNull(),
  status: jobStatusEnum("status").notNull().default("QUEUED"),
  total: integer("total").notNull().default(0),
  queued: integer("queued").notNull().default(0),
  pending: integer("pending").notNull().default(0),
  sent: integer("sent").notNull().default(0),
  delivered: integer("delivered").notNull().default(0),
  read: integer("read").notNull().default(0),
  failed: integer("failed").notNull().default(0),
  replied: integer("replied").notNull().default(0),
  // Coexistence bulk sends: the CSV-column mapping used to fill the template
  // variables, e.g. {"1": "name", "2": "order_id"}. NULL for other jobs.
  waiaTemplateMapping: jsonb("waia_template_mapping"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const jobsRelations = relations(jobs, ({ one, many }) => ({
  user: one(users, {
    fields: [jobs.userId],
    references: [users.id],
  }),
  channel: one(channels, {
    fields: [jobs.channelId],
    references: [channels.id],
  }),
  messages: many(messages),
}));

// Messages table
export const messages = pgTable("messages", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  to: text("to").notNull(), // Phone number in E.164 format
  name: text("name"),
  email: text("email"),
  body: text("body").notNull(),
  header: text("header"),
  footer: text("footer"),
  buttons: jsonb("buttons").notNull().default([]), // Array of button objects: [{ type, title, id }]
  messageType: varchar("message_type", { length: 50 }).default("text_buttons"), // text_buttons, image, image_buttons, video_buttons, document
  mediaUrl: text("media_url"), // WHAPI media ID or URL for image/video/document
  providerMessageId: text("provider_message_id"), // WHAPI message ID from response
  // Coexistence (Meta template) sends: the approved template row + the positional
  // {{1}},{{2}} body values. NULL for WHAPI messages.
  waiaTemplateId: integer("waia_template_id"),
  waiaTemplateParams: jsonb("waia_template_params").default([]),
  // Provider request payload, kept for the Outbox message detail (e.g. the
  // {type:"template", template:{name,language,components}} object for Meta).
  payload: jsonb("payload"),
  status: messageStatusEnum("status").notNull().default("QUEUED"),
  lastReply: text("last_reply"), // Text content of last reply received
  lastReplyType: lastReplyTypeEnum("last_reply_type"), // Type of reply: text, buttons_reply, list_reply, other
  lastReplyPayload: jsonb("last_reply_payload"), // Full webhook payload for audit
  lastReplyAt: timestamp("last_reply_at"),
  sentAt: timestamp("sent_at"), // When message was sent to WHAPI
  deliveredAt: timestamp("delivered_at"), // When message was delivered to recipient
  readAt: timestamp("read_at"), // When message was read by recipient
  repliedAt: timestamp("replied_at"), // When recipient replied
  error: text("error"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  providerMessageIdIdx: uniqueIndex("messages_provider_message_id_idx").on(table.providerMessageId),
}));

export const messagesRelations = relations(messages, ({ one }) => ({
  job: one(jobs, {
    fields: [messages.jobId],
    references: [jobs.id],
  }),
}));

// Inbox chat messages (WHAPI first). Separate from `messages`, which is tied to
// a campaign `job`; this table stores 1:1 conversation history in both
// directions and is the source of truth for the Inbox page.
export const chatMessages = pgTable("chat_messages", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  channelId: integer("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
  provider: providerEnum("provider").notNull().default("whapi"),
  providerMessageId: text("provider_message_id"),
  contactPhone: text("contact_phone").notNull(), // digits only, from chat_id
  contactName: text("contact_name"),
  direction: chatDirectionEnum("direction").notNull(),
  // Who authored the message: the customer, a human agent, or the chatbot.
  // `system` is reserved for automated/system events. Nullable because rows
  // written before the column existed are backfilled after `db:push`.
  sender: varchar("sender", { length: 16 }),
  // Display name of the human who sent an outbound message (owner or agent), for
  // attribution in the thread. Denormalized so it survives renames/deletes.
  senderName: text("sender_name"),
  content: text("content").notNull().default(""),
  messageType: varchar("message_type", { length: 50 }).notNull().default("text"),
  // Media attachment (image/video/audio/voice/document/sticker). WHAPI sends a
  // direct `link` when auto-download is on, otherwise only a media id that the
  // /api/media/:mediaId proxy resolves.
  mediaId: text("media_id"),
  mediaUrl: text("media_url"),
  mediaType: varchar("media_type", { length: 30 }),
  mediaMimeType: text("media_mime_type"),
  mediaFileName: text("media_file_name"),
  caption: text("caption"),
  // Outbound delivery state from WHAPI statuses (sent/delivered/read/…).
  status: varchar("status", { length: 20 }),
  // Structured rich-message payload (header, footer, buttons, list sections) for
  // template/interactive/list messages, kept alongside the flattened `content`.
  payload: jsonb("payload"),
  // Latest emoji reaction on this message (Stage 3). WHAPI sends reactions as
  // separate `type: "action"` events targeting a message id; an empty/removed
  // reaction clears it.
  reaction: text("reaction"),
  // WhatsApp message actions (Stage 4). Star is permanent; pin expires on the
  // provider side (we mirror the state locally for instant UI feedback).
  starred: boolean("starred").notNull().default(false),
  pinned: boolean("pinned").notNull().default(false),
  // Private (internal) note — rendered in the thread but never sent to the
  // customer via WhatsApp. Notes carry no provider id and are local-only.
  isPrivate: boolean("is_private").notNull().default(false),
  // Inbound messages start unread; opening the chat stamps this.
  readAt: timestamp("read_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  historyIdx: index("chat_messages_history_idx").on(
    table.channelId,
    table.contactPhone,
    table.createdAt
  ),
  dedupeIdx: uniqueIndex("chat_messages_provider_idx").on(
    table.channelId,
    table.providerMessageId
  ),
  userIdx: index("chat_messages_user_idx").on(table.userId),
  // Thread lookup / paginated Inbox list: newest message per conversation and
  // newest-first message pages within a conversation.
  // `.nullsFirst()` matches PostgreSQL's `ORDER BY ... DESC` default so the
  // index definition is identical to the queried sort order.
  threadIdx: index("chat_messages_thread_idx").on(
    table.userId,
    table.channelId,
    table.contactPhone,
    table.createdAt.desc().nullsFirst(),
    table.id.desc().nullsFirst()
  ),
  // Inbox activity polling: newest inbound rows since the cursor.
  activityIdx: index("chat_messages_activity_idx")
    .on(table.userId, table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst())
    .where(sql`direction = 'in'`),
  // Per-chat unread counts and the distinct-unread-chat sidebar badge.
  unreadIdx: index("chat_messages_unread_idx")
    .on(table.userId, table.channelId, table.contactPhone)
    .where(sql`direction = 'in' AND read_at IS NULL`),
  // Last real (non-note, non-call) message per chat, used by the Chatbot tab
  // and `lastSender`. The partial predicate must match `bot_last` in inbox.ts
  // so PostgreSQL can stream the index in contact/time order without sorting.
  botLastIdx: index("chat_messages_bot_last_idx")
    .on(
      table.userId,
      table.channelId,
      table.contactPhone,
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
      table.sender
    )
    .where(
      sql`COALESCE(is_private, false) = false AND COALESCE(message_type, '') NOT IN ('call', 'note')`
    ),
}));

export const chatMessagesRelations = relations(chatMessages, ({ one }) => ({
  user: one(users, { fields: [chatMessages.userId], references: [users.id] }),
  channel: one(channels, { fields: [chatMessages.channelId], references: [channels.id] }),
}));

// Inbox chat list. One row per (channel, contact), upserted by the WHAPI sync
// job so the sidebar shows the full contact list even for chats that never
// produced a message we kept (e.g. reactions-only or media-only history).
export const chatContacts = pgTable("chat_contacts", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  channelId: integer("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
  provider: providerEnum("provider").notNull().default("whapi"),
  contactPhone: text("contact_phone").notNull(),
  contactName: text("contact_name"),
  // Group chats vs 1:1. Groups are keyed by their `@g.us` id (digits only, like
  // contactPhone); this flag distinguishes them from a long phone number and
  // drives the Inbox "Groups" tab and the `/groups/{id}` metadata lookup.
  isGroup: boolean("is_group").notNull().default(false),
  // WhatsApp migrated some contacts to LIDs (privacy identifiers). Their chat is
  // still listed under the phone JID, but `/messages/list` only answers for
  // `<lid>@lid` — so history sync needs both ids. See `inboxMessageChatIds`.
  whapiLid: text("whapi_lid"),
  lastMessageAt: timestamp("last_message_at"),
  lastSyncedAt: timestamp("last_synced_at").notNull().defaultNow(),
  // When the full message history was last backfilled. NULL = never; the sync
  // then walks back to the beginning once, then only pulls new messages.
  historySyncedAt: timestamp("history_synced_at"),
  // CRM notes and tags for the contact (Phase 2 contact profile panel).
  notes: text("notes"),
  tags: jsonb("tags"),
  // WhatsApp public profile (Stage 2). Avatar comes free from GET /chats;
  // About needs GET /contacts/{id}/profile and is refreshed lazily (24h TTL).
  profilePicUrl: text("profile_pic_url"),
  about: text("about"),
  profileFetchedAt: timestamp("profile_fetched_at"),
  // Assignment (Stage 2). null = unassigned; deleting a user frees their chats.
  assignedTo: integer("assigned_to").references(() => users.id, { onDelete: "set null" }),
  assignedAt: timestamp("assigned_at"),
  // The agent who previously held this chat (Stage 2 CRM). Preserved across
  // reassignments so the contact panel can show "last assigned".
  lastAssignedTo: integer("last_assigned_to").references(() => users.id, { onDelete: "set null" }),
  // Routed department (Stage 2 CRM). null = unassigned.
  departmentId: integer("department_id").references(() => departments.id, { onDelete: "set null" }),
  // Optional routed branch (top of the Inbox routing hierarchy).
  branchId: integer("branch_id").references(() => branches.id, { onDelete: "set null" }),
  // Customer's device, parsed from the WHAPI webhook `source`/`device` on inbound
  // messages ("iphone" | "android" | "web" | "business" | "unknown", or null).
  deviceType: text("device_type"),
  // "open" | "resolved" (Stage 2).
  status: text("status").notNull().default("open"),
  // True while a chatbot/workflow is actively handling this conversation. Set
  // when a workflow starts responding and cleared when a human agent replies.
  isBotActive: boolean("is_bot_active").notNull().default(false),
  // Chat-level WhatsApp settings (Stage 4): pinned to the top of the chat list,
  // muted until a timestamp (NULL = unmuted), and disappearing-message TTL
  // ("none" | "day" | "week" | "quarter"). Mirrored locally for the UI.
  pinned: boolean("pinned").notNull().default(false),
  mutedUntil: timestamp("muted_until"),
  ephemeral: text("ephemeral"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  contactIdx: uniqueIndex("chat_contacts_channel_phone_idx").on(
    table.channelId,
    table.contactPhone
  ),
  userIdx: index("chat_contacts_user_idx").on(table.userId),
  assignedIdx: index("chat_contacts_assigned_idx").on(table.userId, table.assignedTo),
  statusIdx: index("chat_contacts_status_idx").on(table.userId, table.status),
}));

// Stage 3 — Agent productivity tools.
//
// Quick replies: a tenant-shared library of canned responses (`/shortcut`).
// `userId` is the tenant owner (effectiveUserId), not the agent who uses it.
export const quickReplies = pgTable("quick_replies", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  // Stored lowercase, without the leading slash: "price" renders as "/price".
  shortcut: varchar("shortcut", { length: 32 }).notNull(),
  content: text("content").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  userShortcutIdx: uniqueIndex("quick_replies_user_shortcut_idx").on(
    table.userId,
    table.shortcut
  ),
}));

// Labels: local CRM only. These are NOT mirrored to WhatsApp, so they do not
// consume WHAPI quota and do not touch the workflow Chatbot/Inquiries labeling.
export const labels = pgTable("labels", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 50 }).notNull(),
  // #rrggbb
  color: varchar("color", { length: 7 }).notNull().default("#6366f1"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  userNameIdx: uniqueIndex("labels_user_name_idx").on(
    table.userId,
    sql`lower(${table.name})`
  ),
}));

// Which labels are applied to which conversation. Keyed by `chat_contacts.id`
// so a label follows the conversation (channel + phone), not just the number.
export const chatLabels = pgTable("chat_labels", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  chatContactId: integer("chat_contact_id")
    .notNull()
    .references(() => chatContacts.id, { onDelete: "cascade" }),
  labelId: integer("label_id")
    .notNull()
    .references(() => labels.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  contactLabelIdx: uniqueIndex("chat_labels_contact_label_idx").on(
    table.chatContactId,
    table.labelId
  ),
  labelIdx: index("chat_labels_label_idx").on(table.labelId),
}));

export const chatContactsRelations = relations(chatContacts, ({ one, many }) => ({
  user: one(users, {
    fields: [chatContacts.userId],
    references: [users.id],
    relationName: "chatContactUser",
  }),
  assignee: one(users, {
    fields: [chatContacts.assignedTo],
    references: [users.id],
    relationName: "chatContactAssignee",
  }),
  channel: one(channels, { fields: [chatContacts.channelId], references: [channels.id] }),
  labels: many(chatLabels),
}));

export const quickRepliesRelations = relations(quickReplies, ({ one }) => ({
  user: one(users, { fields: [quickReplies.userId], references: [users.id] }),
}));

export const labelsRelations = relations(labels, ({ one, many }) => ({
  user: one(users, { fields: [labels.userId], references: [users.id] }),
  chats: many(chatLabels),
}));

export const chatLabelsRelations = relations(chatLabels, ({ one }) => ({
  chatContact: one(chatContacts, {
    fields: [chatLabels.chatContactId],
    references: [chatContacts.id],
  }),
  label: one(labels, { fields: [chatLabels.labelId], references: [labels.id] }),
}));

// ---------------------------------------------------------------------------
// WhatsApp Channels (newsletters) — broadcast-only, gated by
// `plans.newsletterAccess`.
//
// A newsletter belongs to one QR channel (the WhatsApp account that follows or
// owns it): the gateway token lives on `channels`, so without `channelId` we
// could not send a post or read history. `trackingEnabled` mirrors the WHAPI
// per-account poll-tracking subscription (one channel at a time).
// ---------------------------------------------------------------------------
export const newsletters = pgTable("newsletters", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  channelId: integer("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
  // WhatsApp Channel id, always `<digits>@newsletter`.
  whapiNewsletterId: text("whapi_newsletter_id").notNull(),
  name: text("name").notNull(),
  description: text("description"),
  subscriberCount: integer("subscriber_count").notNull().default(0),
  // Poll vote callbacks only arrive while tracking is on (WHAPI allows one
  // tracked channel per account, so setting it clears the siblings).
  trackingEnabled: boolean("tracking_enabled").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  // One row per WhatsApp channel per tenant, whichever device follows it: the
  // same channel followed by two QR channels used to create two rows (and a
  // duplicate "named after its id" row when a webhook arrived first).
  newsletterIdx: uniqueIndex("newsletters_user_newsletter_idx").on(
    table.userId,
    table.whapiNewsletterId
  ),
  userIdx: index("newsletters_user_idx").on(table.userId),
}));

// Posts published in a channel (ours and other admins'). `pollResults` holds
// the last `messages.patch` poll snapshot:
// `{ title, options: [{ id, name, count }], total }`.
export const channelPosts = pgTable("channel_posts", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  newsletterId: integer("newsletter_id")
    .notNull()
    .references(() => newsletters.id, { onDelete: "cascade" }),
  providerMessageId: text("provider_message_id").notNull(),
  content: text("content").notNull().default(""),
  // text | image | video | sticker | voice | poll | link (WhatsApp Channels
  // support only these; documents/contacts are rejected by the gateway).
  messageType: varchar("message_type", { length: 32 }).notNull().default("text"),
  mediaType: varchar("media_type", { length: 32 }),
  mediaUrl: text("media_url"),
  pollResults: jsonb("poll_results"),
  isPaidPartnership: boolean("is_paid_partnership").notNull().default(false),
  // false when another admin of the same channel published the post.
  fromMe: boolean("from_me").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  postIdx: uniqueIndex("channel_posts_newsletter_message_idx").on(
    table.newsletterId,
    table.providerMessageId
  ),
  timelineIdx: index("channel_posts_timeline_idx").on(table.newsletterId, table.createdAt),
  userIdx: index("channel_posts_user_idx").on(table.userId),
}));

export const newslettersRelations = relations(newsletters, ({ one, many }) => ({
  user: one(users, { fields: [newsletters.userId], references: [users.id] }),
  channel: one(channels, { fields: [newsletters.channelId], references: [channels.id] }),
  posts: many(channelPosts),
}));

export const channelPostsRelations = relations(channelPosts, ({ one }) => ({
  newsletter: one(newsletters, {
    fields: [channelPosts.newsletterId],
    references: [newsletters.id],
  }),
}));

export type Newsletter = typeof newsletters.$inferSelect;
export type InsertNewsletter = typeof newsletters.$inferInsert;
export type ChannelPost = typeof channelPosts.$inferSelect;
export type InsertChannelPost = typeof channelPosts.$inferInsert;

// Workflows table (for Chatbot)
export const workflows = pgTable("workflows", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  definitionJson: jsonb("definition_json").notNull().default({}),
  webhookToken: text("webhook_token").notNull().default(sql`gen_random_uuid()::text`),
  isActive: boolean("is_active").notNull().default(true),
  entryNodeId: text("entry_node_id"), // The "welcome" message node ID
  labelManagementEnabled: boolean("label_management_enabled").notNull().default(false), // Per-workflow label assignment toggle
  // Phase 4A-3b-2 — LIVE. Read by `chat-tick.buildHostForTick`: when true the
  // web-chat host gets a booking handler (mutations gated off, see
  // ./server/workflows/chat-booking.ts); when false a booking node still stops as
  // `unsupported_node`, exactly as in 4A-3a-2. Toggled by the owner
  // `PATCH /api/workflows/:id/web-chat { allowBooking }`.
  webChatBookingEnabled: boolean("web_chat_booking_enabled").notNull().default(false),
  // Phase 5 — lead capture. When true, a completed AI booking copies its
  // collected slots into the `leads` table for follow-up.
  captureLead: boolean("capture_lead").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const workflowsRelations = relations(workflows, ({ one, many }) => ({
  user: one(users, {
    fields: [workflows.userId],
    references: [users.id],
  }),
  executions: many(workflowExecutions),
  sentMessages: many(sentMessages),
}));

// Sent Messages table - tracks which workflow sent which message (for button click routing)
export const sentMessages = pgTable("sent_messages", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  workflowId: integer("workflow_id").notNull().references(() => workflows.id, { onDelete: "cascade" }),
  messageId: text("message_id").notNull(), // WHAPI message ID
  phone: text("phone").notNull(), // Recipient phone number
  messageType: text("message_type").notNull(), // "carousel", "buttons", "list", etc.
  sentAt: timestamp("sent_at").notNull().defaultNow(),
  expiresAt: timestamp("expires_at").notNull().default(sql`NOW() + INTERVAL '24 hours'`), // Auto-cleanup after 24h
}, (table) => ({
  messageIdIdx: uniqueIndex("sent_messages_message_id_idx").on(table.messageId),
}));

export const sentMessagesRelations = relations(sentMessages, ({ one }) => ({
  workflow: one(workflows, {
    fields: [sentMessages.workflowId],
    references: [workflows.id],
  }),
}));

// Conversation States table - tracks last message per phone number
export const conversationStates = pgTable("conversation_states", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  workflowId: integer("workflow_id").notNull().references(() => workflows.id, { onDelete: "cascade" }),
  phone: text("phone").notNull(), // Sender's phone number
  lastMessageAt: timestamp("last_message_at").notNull().defaultNow(),
  lastMessageDate: timestamp("last_message_date").notNull().defaultNow(), // For "first message of day" check
  currentNodeId: text("current_node_id"), // Track where in the flow
  context: jsonb("context").notNull().default({}), // Stores all workflow variables including HTTP node results
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  workflowPhoneIdx: uniqueIndex("conversation_states_workflow_phone_idx").on(table.workflowId, table.phone),
}));

// First Message Flags - minimal state for "first message of day" trigger.
// Scoped per workflow: two workflows can share a customer (and even a channel),
// and each one greets on its own first contact of the day. Rows written before
// per-workflow scoping carry a NULL `workflow_id`; they are never consulted
// again (the lookup always inserts today's date) and never conflict.
export const firstMessageFlags = pgTable("first_message_flags", {
  phone: varchar("phone", { length: 32 }).notNull(),
  workflowId: integer("workflow_id").references(() => workflows.id, { onDelete: "cascade" }),
  dateLocal: text("date_local").notNull(), // YYYY-MM-DD in Asia/Bahrain timezone
  firstMsgTs: timestamp("first_msg_ts", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  pk: uniqueIndex("first_message_flags_workflow_phone_date_idx").on(
    table.workflowId,
    table.phone,
    table.dateLocal
  ),
}));

export const conversationStatesRelations = relations(conversationStates, ({ one }) => ({
  workflow: one(workflows, {
    fields: [conversationStates.workflowId],
    references: [workflows.id],
  }),
}));

// Workflow Executions table - logs workflow runs for debugging
export const workflowExecutions = pgTable("workflow_executions", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  workflowId: integer("workflow_id").notNull().references(() => workflows.id, { onDelete: "cascade" }),
  phone: text("phone").notNull(), // Sender's phone number (web chat uses "web_<uuid>")
  // Phase 4A-3a-1 — origin channel. Existing rows backfill to 'whatsapp' via the
  // column default; web chat rows will set 'web_chat' once 4A-3a-2 lands.
  channel: text("channel").notNull().default("whatsapp"),
  messageType: incomingMessageTypeEnum("message_type").notNull(),
  triggerData: jsonb("trigger_data").notNull().default({}), // Incoming webhook payload
  responsesSent: jsonb("responses_sent").notNull().default([]), // What we sent back
  status: workflowExecutionStatusEnum("status").notNull().default("SUCCESS"),
  errorMessage: text("error_message"),
  executedAt: timestamp("executed_at").notNull().defaultNow(),
});

export const workflowExecutionsRelations = relations(workflowExecutions, ({ one }) => ({
  workflow: one(workflows, {
    fields: [workflowExecutions.workflowId],
    references: [workflows.id],
  }),
}));

// Label Logs table - tracks label sync, creation, and assignment operations
export const labelLogs = pgTable("label_logs", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  channelId: integer("channel_id").references(() => channels.id, { onDelete: "set null" }),
  operation: labelLogOperationEnum("operation").notNull(), // sync, create, assign, remove
  labelType: text("label_type"), // "chatbot" or "inquiry"
  labelId: text("label_id"), // WHAPI label ID
  labelName: text("label_name"), // Label name
  chatId: text("chat_id"), // For assign/remove operations
  status: labelLogStatusEnum("status").notNull(),
  requestPayload: jsonb("request_payload").default({}), // API request payload
  responseData: jsonb("response_data").default({}), // API response or error
  errorMessage: text("error_message"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const labelLogsRelations = relations(labelLogs, ({ one }) => ({
  user: one(users, {
    fields: [labelLogs.userId],
    references: [users.id],
  }),
  channel: one(channels, {
    fields: [labelLogs.channelId],
    references: [channels.id],
  }),
}));

// AI usage logs — one row per LLM call made by an `action.ai_agent` node.
// Phase 1 is LOGGING ONLY: nothing here blocks a request or enforces a cap.
// Phase 3 adds the daily spend ceiling on top of these rows.
export const aiUsageLogs = pgTable("ai_usage_logs", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  workflowId: integer("workflow_id").references(() => workflows.id, { onDelete: "set null" }),
  nodeId: text("node_id"), // Flow node id — for per-node cost debugging
  provider: text("provider").notNull(), // 'deepseek' | 'groq' | 'mock'
  model: text("model").notNull(),
  channel: text("channel").notNull().default("whatsapp"), // 'whatsapp' | 'web_chat' | 'sandbox'
  conversationPhone: text("conversation_phone"), // WhatsApp phone or web_<uuid> session key
  promptTokens: integer("prompt_tokens").notNull().default(0),
  completionTokens: integer("completion_tokens").notNull().default(0),
  totalTokens: integer("total_tokens").notNull().default(0),
  latencyMs: integer("latency_ms").notNull().default(0),
  success: boolean("success").notNull().default(true),
  finishReason: text("finish_reason"), // 'stop' | 'length' | 'error'
  errorMessage: text("error_message"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  userCreatedIdx: index("ai_usage_logs_user_created_idx").on(table.userId, table.createdAt),
  workflowCreatedIdx: index("ai_usage_logs_workflow_created_idx").on(table.workflowId, table.createdAt),
}));

export const aiUsageLogsRelations = relations(aiUsageLogs, ({ one }) => ({
  user: one(users, {
    fields: [aiUsageLogs.userId],
    references: [users.id],
  }),
  workflow: one(workflows, {
    fields: [aiUsageLogs.workflowId],
    references: [workflows.id],
  }),
}));

export type AiUsageLog = typeof aiUsageLogs.$inferSelect;
export type InsertAiUsageLog = typeof aiUsageLogs.$inferInsert;

// Leads table — AI-collected leads (completed bookings + unanswered questions)
// copied out of a conversation when `workflows.capture_lead` is enabled.
export const leads = pgTable("leads", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  workflowId: integer("workflow_id").references(() => workflows.id, { onDelete: "set null" }),
  nodeId: text("node_id"), // which AI node produced the lead
  channel: text("channel").notNull().default("whatsapp"), // whatsapp | web_chat

  // Contact (dedupe key)
  phone: text("phone").notNull(),

  // Full snapshot of the slots the customer provided.
  collectedSlotsJson: jsonb("collected_slots_json").notNull().default({}),

  // Why it became a lead: completed_booking | capture_lead | no_answer | declined_verification | handover
  source: text("source").notNull().default("completed_booking"),

  // The raw question/message that had no answer (feeds the unanswered KPI).
  question: text("question"),

  status: text("status").notNull().default("new"), // new | contacted | converted | closed
  notes: text("notes"),

  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  workflowPhoneIdx: index("leads_workflow_phone_idx").on(table.workflowId, table.phone),
  statusIdx: index("leads_status_idx").on(table.status),
}));

export const leadsRelations = relations(leads, ({ one }) => ({
  user: one(users, {
    fields: [leads.userId],
    references: [users.id],
  }),
  workflow: one(workflows, {
    fields: [leads.workflowId],
    references: [workflows.id],
  }),
}));

export type Lead = typeof leads.$inferSelect;
export type InsertLead = typeof leads.$inferInsert;

// Audit Logs table
export const auditLogs = pgTable("audit_logs", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  actorUserId: integer("user_id").references(() => users.id, { onDelete: "set null" }), // Admin who performed action (mapped to user_id column)
  targetType: text("target_type"), // user, channel, plan, payment, etc.
  targetId: integer("target_id"), // ID of the target
  targetUserId: integer("target_user_id").references(() => users.id, { onDelete: "cascade" }), // User the action was performed on
  action: text("action").notNull(), // ban_user, approve_payment, delete_channel, etc.
  reason: text("reason"), // Optional reason for action
  meta: jsonb("meta").notNull().default({}),
  ip: text("ip"), // IP address
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const auditLogsRelations = relations(auditLogs, ({ one }) => ({
  actor: one(users, {
    fields: [auditLogs.actorUserId],
    references: [users.id],
  }),
}));

// Bulk logs table for message sending and webhook event tracking
export const bulkLogs = pgTable("bulk_logs", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  jobId: integer("job_id").references(() => jobs.id, { onDelete: "cascade" }),
  level: bulkLogLevelEnum("level").notNull(),
  category: bulkLogCategoryEnum("category").notNull(),
  message: text("message").notNull(),
  meta: jsonb("meta"), // Additional structured data
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const bulkLogsRelations = relations(bulkLogs, ({ one }) => ({
  user: one(users, {
    fields: [bulkLogs.userId],
    references: [users.id],
  }),
  job: one(jobs, {
    fields: [bulkLogs.jobId],
    references: [jobs.id],
  }),
}));

// Settings table for global app configuration
export const settings = pgTable("settings", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  key: text("key").notNull().unique(),
  value: text("value"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Balance Transactions table (admin main balance pool)
export const balanceTransactions = pgTable("balance_transactions", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  type: balanceTransactionTypeEnum("type").notNull(),
  days: integer("days").notNull(), // Positive integer
  channelId: integer("channel_id").references(() => channels.id, { onDelete: "cascade" }),
  userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
  note: text("note").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Channel Days Ledger table (per-channel days allocations)
export const channelDaysLedger = pgTable("channel_days_ledger", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  channelId: integer("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
  days: integer("days").notNull(), // Number of days added
  source: channelDaysSourceEnum("source").notNull(), // Where the days came from
  balanceTransactionId: integer("balance_transaction_id").references(() => balanceTransactions.id, { onDelete: "set null" }),
  subscriptionId: integer("subscription_id").references(() => subscriptions.id, { onDelete: "set null" }),
  offlinePaymentId: integer("offline_payment_id").references(() => offlinePayments.id, { onDelete: "set null" }),
  metadata: jsonb("metadata").default({}), // Additional info (admin user, notes, etc.)
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const balanceTransactionsRelations = relations(balanceTransactions, ({ one }) => ({
  channel: one(channels, {
    fields: [balanceTransactions.channelId],
    references: [channels.id],
  }),
  user: one(users, {
    fields: [balanceTransactions.userId],
    references: [users.id],
  }),
}));

export const channelDaysLedgerRelations = relations(channelDaysLedger, ({ one }) => ({
  channel: one(channels, {
    fields: [channelDaysLedger.channelId],
    references: [channels.id],
  }),
  balanceTransaction: one(balanceTransactions, {
    fields: [channelDaysLedger.balanceTransactionId],
    references: [balanceTransactions.id],
  }),
  subscription: one(subscriptions, {
    fields: [channelDaysLedger.subscriptionId],
    references: [subscriptions.id],
  }),
  offlinePayment: one(offlinePayments, {
    fields: [channelDaysLedger.offlinePaymentId],
    references: [offlinePayments.id],
  }),
}));

// Use Cases table for homepage articles
export const useCases = pgTable("use_cases", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  images: text("images").array().notNull().default(sql`'{}'`), // Array of image URLs for carousel
  sortOrder: integer("sort_order").notNull().default(0),
  published: boolean("published").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Homepage Features table for features section
export const homepageFeatures = pgTable("homepage_features", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  icon: text("icon"), // lucide-react icon name
  sortOrder: integer("sort_order").notNull().default(0),
  published: boolean("published").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Phonebooks table - Contact lists for bulk messaging
export const phonebooks = pgTable("phonebooks", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  // Extra CSV header names seen when contacts were imported, e.g. ["order_id"].
  // Used to offer template-variable mapping columns in the Send page.
  csvColumns: jsonb("csv_columns").notNull().default([]),
  // Template + variable mapping chosen during CSV import, so the Send page can
  // pre-fill the mapping for this phonebook (users can still override it).
  defaultTemplateId: integer("default_template_id"),
  defaultTemplateMapping: jsonb("default_template_mapping"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const phonebooksRelations = relations(phonebooks, ({ one, many }) => ({
  user: one(users, {
    fields: [phonebooks.userId],
    references: [users.id],
  }),
  contacts: many(phonebookContacts),
}));

// Phonebook Contacts table - Individual contacts with pre-filled messages
export const phonebookContacts = pgTable("phonebook_contacts", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  phonebookId: integer("phonebook_id").notNull().references(() => phonebooks.id, { onDelete: "cascade" }),
  
  // Contact Info
  phone: varchar("phone", { length: 50 }).notNull(),
  name: varchar("name", { length: 255 }).notNull(),
  email: varchar("email", { length: 255 }),
  // Extra CSV columns for this row, e.g. {"order_id": "A-1042", "city": "Manama"}.
  // Standard columns (phone_number/name/email/message parts) are not duplicated here.
  data: jsonb("data").notNull().default({}),
  
  // Message Configuration (supports 5 types)
  messageType: varchar("message_type", { length: 50 }).notNull().default("text_buttons"), // text_buttons, image, image_buttons, video_buttons, document
  header: text("header"), // Optional header text
  body: text("body").notNull(),
  footer: text("footer"), // Optional footer text
  mediaUrl: text("media_url"), // WHAPI media ID for image/video/document
  
  // Buttons (max 3 - maintains button_id pattern)
  button1Text: varchar("button1_text", { length: 255 }),
  button1Type: varchar("button1_type", { length: 20 }), // quick_reply, url, call
  button1Value: text("button1_value"), // URL or phone number
  button1Id: varchar("button1_id", { length: 50 }), // Button reference ID
  
  button2Text: varchar("button2_text", { length: 255 }),
  button2Type: varchar("button2_type", { length: 20 }),
  button2Value: text("button2_value"),
  button2Id: varchar("button2_id", { length: 50 }),
  
  button3Text: varchar("button3_text", { length: 255 }),
  button3Type: varchar("button3_type", { length: 20 }),
  button3Value: text("button3_value"),
  button3Id: varchar("button3_id", { length: 50 }),
  
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  // Server-side contacts pagination and newest-first ordering.
  phonebookIdx: index("phonebook_contacts_phonebook_idx").on(
    table.phonebookId,
    table.createdAt.desc().nullsFirst(),
    table.id.desc().nullsFirst()
  ),
}));

export const phonebookContactsRelations = relations(phonebookContacts, ({ one }) => ({
  phonebook: one(phonebooks, {
    fields: [phonebookContacts.phonebookId],
    references: [phonebooks.id],
  }),
}));

// Media Uploads table - Track uploaded media files
export const mediaUploads = pgTable("media_uploads", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  
  whapiMediaId: varchar("whapi_media_id", { length: 255 }).notNull(), // From WHAPI response
  fileName: varchar("file_name", { length: 255 }),
  fileType: varchar("file_type", { length: 50 }), // image, video, document
  fileSizeMB: integer("file_size_mb"), // File size in MB (stored as integer for simplicity)
  
  expiresAt: timestamp("expires_at"), // WHAPI stores for 30 days
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const mediaUploadsRelations = relations(mediaUploads, ({ one }) => ({
  user: one(users, {
    fields: [mediaUploads.userId],
    references: [users.id],
  }),
}));

// Subscribers table - Track WhatsApp subscribers (opt-in/opt-out)
export const subscribers = pgTable("subscribers", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  
  // Subscriber Info
  phone: varchar("phone", { length: 50 }).notNull(),
  name: varchar("name", { length: 255 }).notNull().default(""), // Subscriber name (can be edited)
  
  // Status
  status: subscriberStatusEnum("status").notNull().default("subscribed"),
  
  // Timestamps
  subscribedAt: timestamp("subscribed_at"),
  unsubscribedAt: timestamp("unsubscribed_at"),
  lastUpdated: timestamp("last_updated").notNull().defaultNow(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  // Unique constraint: one subscriber record per user per phone
  uniqueUserPhone: uniqueIndex("unique_user_phone_subscribers").on(table.userId, table.phone),
}));

export const subscribersRelations = relations(subscribers, ({ one }) => ({
  user: one(users, {
    fields: [subscribers.userId],
    references: [users.id],
  }),
}));

// Capture Sequences table - Defines capture zones in workflows
export const captureSequences = pgTable("capture_sequences", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  workflowId: integer("workflow_id").notNull().references(() => workflows.id, { onDelete: "cascade" }),
  
  // Sequence Configuration
  sequenceName: varchar("sequence_name", { length: 255 }).notNull(),
  startNodeId: text("start_node_id").notNull(), // Node ID where capture starts
  endNodeId: text("end_node_id").notNull(), // Node ID where capture ends (must have save/cancel buttons)
  
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const captureSequencesRelations = relations(captureSequences, ({ one, many }) => ({
  user: one(users, {
    fields: [captureSequences.userId],
    references: [users.id],
  }),
  workflow: one(workflows, {
    fields: [captureSequences.workflowId],
    references: [workflows.id],
  }),
  entries: many(capturedData),
}));

// Captured Data table - Stores submitted capture sessions (after Save clicked)
export const capturedData = pgTable("captured_data", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  sequenceId: integer("sequence_id").notNull().references(() => captureSequences.id, { onDelete: "cascade" }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  channelId: integer("channel_id").references(() => channels.id, { onDelete: "set null" }),
  
  // Contact Info
  phone: varchar("phone", { length: 50 }).notNull(),
  
  // Captured Data (JSON array of button clicks)
  clicksJson: jsonb("clicks_json").notNull().default([]), // [{nodeId, nodeName, buttonText, buttonId, timestamp}]
  
  // Metadata
  workflowName: varchar("workflow_name", { length: 255 }),
  sequenceName: varchar("sequence_name", { length: 255 }),
  
  savedAt: timestamp("saved_at").notNull().defaultNow(),
});

export const capturedDataRelations = relations(capturedData, ({ one }) => ({
  sequence: one(captureSequences, {
    fields: [capturedData.sequenceId],
    references: [captureSequences.id],
  }),
  user: one(users, {
    fields: [capturedData.userId],
    references: [users.id],
  }),
  channel: one(channels, {
    fields: [capturedData.channelId],
    references: [channels.id],
  }),
}));

// ============================================================================
// PWA PUSH NOTIFICATIONS
// ============================================================================

// One row per subscribed device/browser. `userId` is the tenant owner id (via
// effectiveUserId), so a notification for an inbound message reaches every
// device on the account — the owner's and its agents'.
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    keys: jsonb("keys").$type<{ p256dh: string; auth: string }>().notNull(),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => ({
    endpointUnique: uniqueIndex("push_subscriptions_endpoint_idx").on(table.endpoint),
  })
);

export const pushSubscriptionsRelations = relations(pushSubscriptions, ({ one }) => ({
  user: one(users, {
    fields: [pushSubscriptions.userId],
    references: [users.id],
  }),
}));

// ============================================================================
// BOOKING SCHEDULER TABLES
// ============================================================================

// Booking Services table - Groups departments by service/context (e.g., "Saloon", "Hospital", "Arabic", "English")
export const bookingServices = pgTable("booking_services", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  slotLabels: text("slot_labels").array(), // Custom labels for time slots (e.g., weekdays or Morning/Evening/Night)
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const bookingServicesRelations = relations(bookingServices, ({ one, many }) => ({
  user: one(users, {
    fields: [bookingServices.userId],
    references: [users.id],
  }),
  departments: many(bookingDepartments),
}));

// Departments table - Groups staff by department
export const bookingDepartments = pgTable("booking_departments", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  serviceId: integer("service_id").references(() => bookingServices.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const bookingDepartmentsRelations = relations(bookingDepartments, ({ one, many }) => ({
  user: one(users, {
    fields: [bookingDepartments.userId],
    references: [users.id],
  }),
  service: one(bookingServices, {
    fields: [bookingDepartments.serviceId],
    references: [bookingServices.id],
  }),
  staff: many(bookingStaff),
}));

// Staff table - Staff members within departments
export const bookingStaff = pgTable("booking_staff", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  departmentId: integer("department_id").notNull().references(() => bookingDepartments.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  phone: varchar("phone", { length: 50 }),
  email: varchar("email", { length: 255 }),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const bookingStaffRelations = relations(bookingStaff, ({ one, many }) => ({
  user: one(users, {
    fields: [bookingStaff.userId],
    references: [users.id],
  }),
  department: one(bookingDepartments, {
    fields: [bookingStaff.departmentId],
    references: [bookingDepartments.id],
  }),
  slots: many(bookingStaffSlots),
  bookings: many(bookings),
}));

// Staff Slots table - Recurring weekly availability for staff
export const bookingStaffSlots = pgTable("booking_staff_slots", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  staffId: integer("staff_id").notNull().references(() => bookingStaff.id, { onDelete: "cascade" }),
  dayOfWeek: integer("day_of_week").notNull(), // 0 = Sunday, 1 = Monday, ..., 6 = Saturday
  startTime: varchar("start_time", { length: 10 }).notNull(), // Format: "HH:MM" (24hr)
  endTime: varchar("end_time", { length: 10 }).notNull(), // Format: "HH:MM" (24hr)
  slotDuration: integer("slot_duration").notNull().default(30), // Duration in minutes
  capacity: integer("capacity").notNull().default(1), // Max bookings per slot
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const bookingStaffSlotsRelations = relations(bookingStaffSlots, ({ one }) => ({
  staff: one(bookingStaff, {
    fields: [bookingStaffSlots.staffId],
    references: [bookingStaff.id],
  }),
}));

// Bookings table - Actual bookings made by end-users
export const bookings = pgTable("bookings", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  workflowId: integer("workflow_id").references(() => workflows.id, { onDelete: "set null" }),
  departmentId: integer("department_id").notNull().references(() => bookingDepartments.id, { onDelete: "cascade" }),
  staffId: integer("staff_id").notNull().references(() => bookingStaff.id, { onDelete: "cascade" }),
  
  // Booking Node Configuration (for differentiating multiple schedulers in same workflow)
  nodeId: varchar("node_id", { length: 100 }), // Workflow node ID
  bookingLabel: varchar("booking_label", { length: 255 }), // User-defined label (e.g., "Doctor Visit", "Consultation")
  
  // Booking Details
  slotDate: varchar("slot_date", { length: 10 }).notNull(), // Format: "YYYY-MM-DD"
  // NULL = single-day booking (occupies only slotDate). Non-NULL marks the last
  // occupied day of a multi-day booking; [slotDate, endDate] is inclusive.
  endDate: varchar("end_date", { length: 10 }), // Format: "YYYY-MM-DD"
  startTime: varchar("start_time", { length: 10 }).notNull(), // Format: "HH:MM"
  endTime: varchar("end_time", { length: 10 }).notNull(), // Format: "HH:MM"
  // Last day's own time window; NULL = same as startTime/endTime (or single-day).
  endDayStartTime: varchar("end_day_start_time", { length: 5 }), // Format: "HH:MM"
  endDayEndTime: varchar("end_day_end_time", { length: 5 }), // Format: "HH:MM"
  
  // Customer Info
  customerPhone: varchar("customer_phone", { length: 50 }).notNull(), // Phone number from chatbot
  customerName: varchar("customer_name", { length: 255 }),
  customField1Label: varchar("custom_field1_label", { length: 255 }),
  customField1Value: varchar("custom_field1_value", { length: 500 }),
  customField2Label: varchar("custom_field2_label", { length: 255 }),
  customField2Value: varchar("custom_field2_value", { length: 500 }),
  
  // Status
  status: bookingStatusEnum("status").notNull().default("pending"),
  
  // Additional Data
  metadata: jsonb("metadata"), // Extra fields collected from chatbot
  
  // Reminder Settings (copied from workflow config at booking creation)
  reminderEnabled: boolean("reminder_enabled").default(false),
  reminderHoursBefore: integer("reminder_hours_before").default(24),
  reminderMessage: text("reminder_message"),
  reminderSent: boolean("reminder_sent").default(false),
  
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  // Index for fast lookup by customer phone (for "Check Bookings" feature)
  customerPhoneIdx: uniqueIndex("bookings_customer_phone_date_idx").on(table.customerPhone, table.slotDate, table.staffId, table.startTime),
  // Index for availability checks (most common query path)
  availabilityIdx: uniqueIndex("bookings_availability_idx").on(table.staffId, table.slotDate, table.startTime, table.status),
}));

export const bookingsRelations = relations(bookings, ({ one, many }) => ({
  user: one(users, {
    fields: [bookings.userId],
    references: [users.id],
  }),
  workflow: one(workflows, {
    fields: [bookings.workflowId],
    references: [workflows.id],
  }),
  department: one(bookingDepartments, {
    fields: [bookings.departmentId],
    references: [bookingDepartments.id],
  }),
  staff: one(bookingStaff, {
    fields: [bookings.staffId],
    references: [bookingStaff.id],
  }),
  customFieldValues: many(bookingCustomFieldValues),
}));

// User-specific booking notification settings
export const userBookingSettings = pgTable("user_booking_settings", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  confirmMessage: text("confirm_message"),
  rescheduleMessage: text("reschedule_message"),
  cancelMessage: text("cancel_message"),
  customDayNames: text("custom_day_names").array(), // Array of 7 custom day names (Sunday-Saturday)
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const userBookingSettingsRelations = relations(userBookingSettings, ({ one }) => ({
  user: one(users, {
    fields: [userBookingSettings.userId],
    references: [users.id],
  }),
}));

// User-defined custom fields (max 5 per tenant). These are for the manual booking
// form (Phase 3B+). They are UNRELATED to the legacy bookings.customField1/2 columns,
// which are a fixed two-field pair used only by the chatbot booking node.
export const bookingCustomFields = pgTable("booking_custom_fields", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 255 }).notNull(),
  fieldType: bookingCustomFieldTypeEnum("field_type").notNull().default("text"),
  isRequired: boolean("is_required").notNull().default(false),
  displayOrder: integer("display_order").notNull().default(0),
  options: text("options").array(), // only for "select" type
  defaultValue: text("default_value"), // stringified; interpreted per fieldType
  // Calculation fields only. Referenced numeric fields stay intact if their type
  // changes or they're soft-deleted; computeCalcValue returns null at read time.
  calcOperation: bookingCalculationOperationEnum("calc_operation"),
  calcFieldAId: integer("calc_field_a_id").references((): AnyPgColumn => bookingCustomFields.id, { onDelete: "set null" }),
  calcFieldBId: integer("calc_field_b_id").references((): AnyPgColumn => bookingCustomFields.id, { onDelete: "set null" }),
  // Formula mode (Phase 3G-7): nullable, canonical {id} form. When set, evaluation
  // uses the formula; when null, the legacy 2-operand path applies.
  calcFormula: text("calc_formula"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const bookingCustomFieldsRelations = relations(bookingCustomFields, ({ one, many }) => ({
  user: one(users, {
    fields: [bookingCustomFields.userId],
    references: [users.id],
  }),
  values: many(bookingCustomFieldValues),
}));

// Stored values for a booking's user-defined custom fields (Phase 3B manual booking)
export const bookingCustomFieldValues = pgTable("booking_custom_field_values", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  bookingId: integer("booking_id").notNull().references(() => bookings.id, { onDelete: "cascade" }),
  fieldId: integer("field_id").notNull().references(() => bookingCustomFields.id, { onDelete: "cascade" }),
  value: text("value").notNull(), // stringified; interpreted per fieldType
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  bookingFieldIdx: uniqueIndex("booking_custom_field_values_booking_field_idx").on(table.bookingId, table.fieldId),
}));

export const bookingCustomFieldValuesRelations = relations(bookingCustomFieldValues, ({ one }) => ({
  booking: one(bookings, {
    fields: [bookingCustomFieldValues.bookingId],
    references: [bookings.id],
  }),
  field: one(bookingCustomFields, {
    fields: [bookingCustomFieldValues.fieldId],
    references: [bookingCustomFields.id],
  }),
}));

// ---------------------------------------------------------------------------
// Booking share links (Feature 3) — password-protected, field-scoped public
// access to a subset of a user's bookings. Max 2 links per user, enforced by
// the unique (userId, slot) index. The token is stored as a SHA-256 hash;
// the plaintext is shown once at creation / regeneration.
// ---------------------------------------------------------------------------

export const shareLinkFieldPermissionSchema = z.enum(["hidden", "read", "write"]);
export type ShareFieldPermission = z.infer<typeof shareLinkFieldPermissionSchema>;

export const shareLinkVisibilitySchema = z.enum(["all", "statuses", "confirmed_upcoming"]);
export const shareLinkBookingStatusSchema = z.enum(["pending", "confirmed", "cancelled", "completed", "no_show"]);

export const shareLinkConfigSchema = z.object({
  visibility: shareLinkVisibilitySchema.default("all"),
  statuses: z.array(shareLinkBookingStatusSchema).default([]),
  dateRange: z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format").nullable(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format").nullable(),
  }).nullable().default(null),
  fieldPermissions: z.record(z.string(), shareLinkFieldPermissionSchema).default({}),
  fieldOrder: z.array(z.string()).optional().default([]),
  allowedActions: z.object({
    edit: z.boolean().default(false),
    cancel: z.boolean().default(false),
    confirm: z.boolean().default(false),
    exportCsv: z.boolean().default(false),
  }).default({}),
});
export type ShareLinkConfig = z.infer<typeof shareLinkConfigSchema>;

export const bookingShareLinks = pgTable("booking_share_links", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  slot: integer("slot").notNull(), // 0 | 1 — max 2 links per user
  tokenHash: varchar("token_hash", { length: 64 }).notNull().unique(),
  passwordHash: varchar("password_hash", { length: 255 }).notNull(),
  description: varchar("description", { length: 255 }),
  config: jsonb("config").$type<ShareLinkConfig>().notNull(),
  configVersion: integer("config_version").notNull().default(1),
  isEnabled: boolean("is_enabled").notNull().default(true),
  expiresAt: timestamp("expires_at"),
  lastAccessedAt: timestamp("last_accessed_at"),
  tokenCreatedAt: timestamp("token_created_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  userSlotIdx: uniqueIndex("booking_share_links_user_slot_idx").on(table.userId, table.slot),
}));

export const bookingShareLinksRelations = relations(bookingShareLinks, ({ one }) => ({
  user: one(users, {
    fields: [bookingShareLinks.userId],
    references: [users.id],
  }),
}));

// ---------------------------------------------------------------------------
// Phase 4A-3a-1 — Web Chat adapter (schema + auth foundation)
//
// A web chat link is an owner-created capability token per workflow (one per
// workflow). The plaintext token is NEVER persisted: only its SHA-256 hex digest
// lives in token_hash, and it is shown to the owner exactly once (create/rotate).
//
// A visitor session gets a sessionKey of the form "web_<uuid>", which is the
// value written to conversation_states.phone — that is the only adaptation on the
// existing conversation-state machinery (no new column).
//
// web_chat_messages is the transcript. `payload` is the PUBLIC projection (safe
// to serialize to the visitor); `node_id` is server-only and must never be sent
// to a public endpoint.
// ---------------------------------------------------------------------------

export const webChatLinks = pgTable("web_chat_links", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  workflowId: integer("workflow_id").notNull().references(() => workflows.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(), // SHA-256 hex (64 chars) — never the plaintext
  label: varchar("label", { length: 255 }),
  isEnabled: boolean("is_enabled").notNull().default(false), // owner must explicitly enable
  expiresAt: timestamp("expires_at"),
  lastUsedAt: timestamp("last_used_at"), // touched by 4A-3a-2 (throttled)
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  tokenHashIdx: uniqueIndex("web_chat_links_token_hash_idx").on(table.tokenHash),
  workflowIdx: uniqueIndex("web_chat_links_workflow_id_idx").on(table.workflowId),
}));

export const webChatLinksRelations = relations(webChatLinks, ({ one, many }) => ({
  user: one(users, {
    fields: [webChatLinks.userId],
    references: [users.id],
  }),
  workflow: one(workflows, {
    fields: [webChatLinks.workflowId],
    references: [workflows.id],
  }),
  sessions: many(webChatSessions),
}));

export const webChatSessions = pgTable("web_chat_sessions", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  workflowId: integer("workflow_id").notNull().references(() => workflows.id, { onDelete: "cascade" }),
  linkId: integer("link_id").notNull().references(() => webChatLinks.id, { onDelete: "cascade" }),
  sessionKey: text("session_key").notNull(), // "web_<uuid>" — the conversation_states.phone value
  ipHash: varchar("ip_hash", { length: 64 }),
  userAgentHash: varchar("user_agent_hash", { length: 64 }),
  status: text("status").notNull().default("active"), // 'active' | 'ended'
  startedAt: timestamp("started_at").notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at").notNull().defaultNow(),
  endedAt: timestamp("ended_at"),
}, (table) => ({
  sessionKeyIdx: uniqueIndex("web_chat_sessions_session_key_idx").on(table.sessionKey),
  workflowLastSeenIdx: index("web_chat_sessions_workflow_last_seen_idx").on(table.workflowId, table.lastSeenAt),
}));

export const webChatSessionsRelations = relations(webChatSessions, ({ one, many }) => ({
  workflow: one(workflows, {
    fields: [webChatSessions.workflowId],
    references: [workflows.id],
  }),
  link: one(webChatLinks, {
    fields: [webChatSessions.linkId],
    references: [webChatLinks.id],
  }),
  messages: many(webChatMessages),
}));

export const webChatMessages = pgTable("web_chat_messages", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(), // monotonic — also the poll cursor
  sessionId: integer("session_id").notNull().references(() => webChatSessions.id, { onDelete: "cascade" }),
  workflowId: integer("workflow_id").notNull().references(() => workflows.id, { onDelete: "cascade" }),
  role: text("role").notNull(), // 'visitor' | 'bot' | 'system'
  kind: text("kind").notNull(), // 'text' | 'buttons' | 'list' | 'call_to_action_buttons' | 'carousel' | 'media' | 'location'
  nodeId: text("node_id"), // SERVER-ONLY — never serialize to a public endpoint
  payload: jsonb("payload").notNull().default({}), // public projection (safe to send to the visitor)
  clientMsgId: text("client_msg_id"), // idempotency key on visitor rows only
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  // NULLs are DISTINCT in Postgres, so bot/system rows (client_msg_id IS NULL)
  // coexist freely while visitor retries with the same key are rejected.
  sessionClientMsgIdx: uniqueIndex("web_chat_messages_session_client_msg_idx").on(table.sessionId, table.clientMsgId),
  sessionIdIdx: index("web_chat_messages_session_id_idx").on(table.sessionId, table.id),
}));

export const webChatMessagesRelations = relations(webChatMessages, ({ one }) => ({
  session: one(webChatSessions, {
    fields: [webChatMessages.sessionId],
    references: [webChatSessions.id],
  }),
  workflow: one(workflows, {
    fields: [webChatMessages.workflowId],
    references: [workflows.id],
  }),
}));

// API payload schemas. The plaintext password goes in; tokenHash/slot/userId are
// server-assigned. `expiresAt` accepts null (clear) or a date string/Date.
const nullableDateSchema = z.union([z.null(), z.coerce.date()]);

export const insertBookingShareLinkSchema = z.object({
  password: z.string().min(1).max(128),
  description: z.string().max(255).optional().nullable(),
  config: shareLinkConfigSchema,
  expiresAt: nullableDateSchema.optional(),
});

export const updateBookingShareLinkSchema = z.object({
  password: z.string().min(1).max(128).optional(),
  description: z.string().max(255).optional().nullable(),
  config: shareLinkConfigSchema.optional(),
  isEnabled: z.boolean().optional(),
  expiresAt: nullableDateSchema.optional(),
});

// Zod schemas for validation
export const insertUserSchema = createInsertSchema(users, {
  email: z.string().email(),
  name: z.string().min(1),
  passwordHash: z.string().min(6),
});

export const insertPlanSchema = createInsertSchema(plans);
export const insertApiKeySchema = createInsertSchema(apiKeys);

export const insertSubscriptionSchema = createInsertSchema(subscriptions);

export const insertOfflinePaymentSchema = createInsertSchema(offlinePayments);

export const insertPlanRequestSchema = createInsertSchema(planRequests, {
  name: z.string().min(1, "Name is required"),
  phone: z.string().min(1, "Phone is required"),
  businessEmail: z.string().email("Invalid email").min(1, "Business email is required"),
  message: z.string().min(1, "Message is required"),
  requestedDate: z.union([z.string(), z.date()]).optional().transform((val) => {
    if (!val) return undefined;
    if (typeof val === 'string') return new Date(val);
    return val;
  }),
});

export const insertChannelSchema = createInsertSchema(channels, {
  label: z.string().min(1),
  phone: z.string().min(1),
});

// Button schema for templates and messages
// Accepts both 'text' (legacy) and 'title' (WHAPI standard), normalizes to 'title'
export const buttonSchema = z.object({
  text: z.string().min(1).optional(), // Legacy field name
  title: z.string().min(1).optional(), // WHAPI standard field name
  type: z.enum(["quick_reply", "url", "call"]),
  value: z.string().nullable().optional(), // URL or phone number for url/call buttons
  id: z.string().optional(), // ID for quick_reply buttons
}).refine((data) => {
  // Must have either text or title
  if (!data.text && !data.title) {
    return false;
  }
  // quick_reply buttons should have an id
  if (data.type === "quick_reply" && !data.id) {
    return false;
  }
  // url and call buttons should have a value
  if ((data.type === "url" || data.type === "call") && !data.value) {
    return false;
  }
  return true;
}, {
  message: "Button validation failed: must have text or title, quick_reply requires id, url/call requires value"
}).transform((data) => {
  // Normalize: use title if it exists, otherwise use text
  return {
    type: data.type,
    title: data.title || data.text,
    ...(data.value !== undefined && { value: data.value }),
    ...(data.id && { id: data.id }),
  };
});

export const insertTemplateSchema = createInsertSchema(templates, {
  title: z.string().min(1),
  body: z.string().min(1),
  buttons: z.array(buttonSchema).default([]),
  messageType: z.enum(["text", "text_buttons", "image_buttons", "video_buttons", "document"]).optional(),
});

export const insertWaiaTemplateSchema = createInsertSchema(waiaTemplates, {
  name: z.string().min(1),
  body: z.string().min(1),
  category: z.enum(["UTILITY", "MARKETING"]).optional(),
  header: z.any().optional().nullable(),
  buttons: z.array(z.any()).default([]),
  bodyExamples: z.array(z.string()).default([]),
});

export const insertJobSchema = createInsertSchema(jobs);

export const insertMessageSchema = createInsertSchema(messages, {
  to: z.string().min(1),
  body: z.string().min(1),
  buttons: z.array(buttonSchema).default([]), // Validate and normalize buttons
});

export const insertChatMessageSchema = createInsertSchema(chatMessages);

export const insertWorkflowSchema = createInsertSchema(workflows, {
  name: z.string().min(1),
});

export const insertAuditLogSchema = createInsertSchema(auditLogs);

export const insertSettingSchema = createInsertSchema(settings, {
  key: z.string().min(1),
});

export const insertBalanceTransactionSchema = createInsertSchema(balanceTransactions, {
  days: z.number().int().positive(),
  note: z.string().min(1),
});

export const insertChannelDaysLedgerSchema = createInsertSchema(channelDaysLedger, {
  days: z.number().int().positive(),
});

export const insertConversationStateSchema = createInsertSchema(conversationStates, {
  phone: z.string().min(1),
});

export const insertFirstMessageFlagSchema = createInsertSchema(firstMessageFlags, {
  phone: z.string().min(1),
  workflowId: z.number().int().positive(),
  dateLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

export const insertWorkflowExecutionSchema = createInsertSchema(workflowExecutions, {
  phone: z.string().min(1),
});

export const insertLabelLogSchema = createInsertSchema(labelLogs).omit({ id: true, createdAt: true });

export const insertBulkLogSchema = createInsertSchema(bulkLogs, {
  message: z.string().min(1),
});

export const insertCouponSchema = z.object({
  code: z.string().min(1).max(50),
  discountPercent: z.number().int().min(0).max(100),
  maxUses: z.number().int().positive().nullable().optional(),
  expiresAt: z.union([z.string(), z.date()]).nullable().optional().transform((val) => {
    if (!val) return null;
    if (typeof val === 'string') return new Date(val);
    return val;
  }),
  status: z.enum(["ACTIVE", "EXPIRED", "DISABLED"]).optional(),
  planScope: z.string().nullable().optional(),
  allowedPlanIds: z.any().nullable().optional(),
  allowedUserIds: z.any().nullable().optional(),
});

export const insertUserCustomPlanSchema = createInsertSchema(userCustomPlans);

export const insertTermsDocumentSchema = createInsertSchema(termsDocuments, {
  type: z.string().min(1),
  version: z.string().min(1),
  title: z.string().min(1),
  content: z.string().min(1),
});

export const insertLedgerSchema = createInsertSchema(ledger, {
  amount: z.number().int(),
});

export const insertWebhookEventSchema = createInsertSchema(webhookEvents, {
  provider: z.string().min(1),
  eventId: z.string().min(1),
  eventType: z.string().min(1),
});

export const insertUseCaseSchema = createInsertSchema(useCases, {
  title: z.string().min(1),
  description: z.string().min(1),
  images: z.array(
    z.string().refine((val) => {
      if (val === "") return true;
      if (val.startsWith("/uploads/")) return true;
      return z.string().url().safeParse(val).success;
    }, { message: "Must be a valid URL or file path" })
  ).min(1, "At least one image is required"),
}).refine(
  (data) => data.images.some((url) => url !== ""),
  { message: "At least one image is required", path: ["images"] }
);

export const insertHomepageFeatureSchema = createInsertSchema(homepageFeatures, {
  title: z.string().min(1),
  description: z.string().min(1),
});

export const insertPhonebookSchema = createInsertSchema(phonebooks, {
  name: z.string().min(1, "Phonebook name is required"),
});

export const insertPhonebookContactSchema = createInsertSchema(phonebookContacts, {
  phone: z.string().min(1, "Phone number is required"),
  name: z.string().min(1, "Contact name is required"),
  body: z.string().min(1, "Message body is required"),
});

export const insertMediaUploadSchema = createInsertSchema(mediaUploads, {
  whapiMediaId: z.string().min(1),
  fileType: z.enum(["image", "video", "document"]),
});

export const insertSubscriberSchema = createInsertSchema(subscribers, {
  phone: z.string().min(1, "Phone number is required"),
  name: z.string().default(""),
  status: z.enum(["subscribed", "unsubscribed"]).optional(),
});

export const insertCaptureSequenceSchema = createInsertSchema(captureSequences, {
  sequenceName: z.string().min(1, "Sequence name is required"),
  startNodeId: z.string().min(1, "Start node ID is required"),
  endNodeId: z.string().min(1, "End node ID is required"),
});

export const insertCapturedDataSchema = createInsertSchema(capturedData, {
  phone: z.string().min(1, "Phone number is required"),
  clicksJson: z.array(z.object({
    nodeId: z.string(),
    nodeName: z.string().optional(),
    buttonText: z.string(),
    buttonId: z.string().optional(),
    timestamp: z.string(),
  })).default([]),
});

// Booking Scheduler Schemas
export const insertBookingServiceSchema = createInsertSchema(bookingServices, {
  name: z.string().min(1, "Service name is required"),
  description: z.string().optional(),
});

export const insertBookingDepartmentSchema = createInsertSchema(bookingDepartments, {
  name: z.string().min(1, "Department name is required"),
  description: z.string().optional(),
  serviceId: z.number().optional(),
});

export const insertBookingStaffSchema = createInsertSchema(bookingStaff, {
  name: z.string().min(1, "Staff name is required"),
  description: z.string().nullable().optional(),
  phone: z.string().optional(),
  email: z.string().email().optional().or(z.literal("")),
});

export const insertBookingStaffSlotSchema = createInsertSchema(bookingStaffSlots, {
  dayOfWeek: z.number().int().min(0).max(6),
  startTime: z.string().regex(/^\d{2}:\d{2}$/, "Time must be in HH:MM format"),
  endTime: z.string().regex(/^\d{2}:\d{2}$/, "Time must be in HH:MM format"),
  slotDuration: z.number().int().min(5).max(480).default(30),
  capacity: z.number().int().min(1).max(100).default(1),
});

export const insertBookingSchema = createInsertSchema(bookings, {
  slotDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format"),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format").optional().nullable(),
  startTime: z.string().regex(/^\d{2}:\d{2}$/, "Time must be in HH:MM format"),
  endTime: z.string().regex(/^\d{2}:\d{2}$/, "Time must be in HH:MM format"),
  endDayStartTime: z.string().regex(/^\d{2}:\d{2}$/, "Time must be in HH:MM format").optional().nullable(),
  endDayEndTime: z.string().regex(/^\d{2}:\d{2}$/, "Time must be in HH:MM format").optional().nullable(),
  customerPhone: z.string().min(1, "Customer phone is required"),
  customerName: z.string().optional(),
  customField1Label: z.string().optional(),
  customField1Value: z.string().optional(),
  customField2Label: z.string().optional(),
  customField2Value: z.string().optional(),
  status: z.enum(["pending", "confirmed", "cancelled", "completed", "no_show"]).default("pending"),
});

export const insertBookingCustomFieldSchema = createInsertSchema(bookingCustomFields, {
  name: z.string().min(1, "Field name is required").max(255),
});

export const insertBookingCustomFieldValueSchema = createInsertSchema(bookingCustomFieldValues);

// TypeScript types
export type User = typeof users.$inferSelect;
export type InsertUser = z.infer<typeof insertUserSchema>;
export type ApiKey = typeof apiKeys.$inferSelect;
export type InsertApiKey = z.infer<typeof insertApiKeySchema>;
export type Plan = typeof plans.$inferSelect;
export type InsertPlan = z.infer<typeof insertPlanSchema>;
export type Subscription = typeof subscriptions.$inferSelect;
export type InsertSubscription = z.infer<typeof insertSubscriptionSchema>;
export type OfflinePayment = typeof offlinePayments.$inferSelect;
export type InsertOfflinePayment = z.infer<typeof insertOfflinePaymentSchema>;
export type PlanRequest = typeof planRequests.$inferSelect;
export type InsertPlanRequest = z.infer<typeof insertPlanRequestSchema>;
export type Channel = typeof channels.$inferSelect;
export type InsertChannel = z.infer<typeof insertChannelSchema>;
export type Template = typeof templates.$inferSelect;
export type InsertTemplate = z.infer<typeof insertTemplateSchema>;
export type WaiaTemplate = typeof waiaTemplates.$inferSelect;
export type InsertWaiaTemplate = z.infer<typeof insertWaiaTemplateSchema>;
export type Job = typeof jobs.$inferSelect;
export type InsertJob = z.infer<typeof insertJobSchema>;
export type Message = typeof messages.$inferSelect;
export type InsertMessage = z.infer<typeof insertMessageSchema>;
export type ChatMessage = typeof chatMessages.$inferSelect;
export type InsertChatMessage = z.infer<typeof insertChatMessageSchema>;
export type ChatContact = typeof chatContacts.$inferSelect;
export type Workflow = typeof workflows.$inferSelect;
export type InsertWorkflow = z.infer<typeof insertWorkflowSchema>;
export type ConversationState = typeof conversationStates.$inferSelect;
export type InsertConversationState = z.infer<typeof insertConversationStateSchema>;
export type FirstMessageFlag = typeof firstMessageFlags.$inferSelect;
export type InsertFirstMessageFlag = z.infer<typeof insertFirstMessageFlagSchema>;
export type WorkflowExecution = typeof workflowExecutions.$inferSelect;
export type InsertWorkflowExecution = z.infer<typeof insertWorkflowExecutionSchema>;
export type LabelLog = typeof labelLogs.$inferSelect;
export type InsertLabelLog = z.infer<typeof insertLabelLogSchema>;
export type AuditLog = typeof auditLogs.$inferSelect;
export type InsertAuditLog = z.infer<typeof insertAuditLogSchema>;
export type Setting = typeof settings.$inferSelect;
export type InsertSetting = z.infer<typeof insertSettingSchema>;
export type BalanceTransaction = typeof balanceTransactions.$inferSelect;
export type InsertBalanceTransaction = z.infer<typeof insertBalanceTransactionSchema>;
export type ChannelDaysLedger = typeof channelDaysLedger.$inferSelect;
export type InsertChannelDaysLedger = z.infer<typeof insertChannelDaysLedgerSchema>;
export type BulkLog = typeof bulkLogs.$inferSelect;
export type InsertBulkLog = z.infer<typeof insertBulkLogSchema>;
export type Coupon = typeof coupons.$inferSelect;
export type InsertCoupon = z.infer<typeof insertCouponSchema>;
export type UserCustomPlan = typeof userCustomPlans.$inferSelect;
export type InsertUserCustomPlan = z.infer<typeof insertUserCustomPlanSchema>;
export type TermsDocument = typeof termsDocuments.$inferSelect;
export type InsertTermsDocument = z.infer<typeof insertTermsDocumentSchema>;
export type Ledger = typeof ledger.$inferSelect;
export type InsertLedger = z.infer<typeof insertLedgerSchema>;
export type WebhookEvent = typeof webhookEvents.$inferSelect;
export type InsertWebhookEvent = z.infer<typeof insertWebhookEventSchema>;
export type UseCase = typeof useCases.$inferSelect;
export type InsertUseCase = z.infer<typeof insertUseCaseSchema>;
export type HomepageFeature = typeof homepageFeatures.$inferSelect;
export type InsertHomepageFeature = z.infer<typeof insertHomepageFeatureSchema>;
export type Phonebook = typeof phonebooks.$inferSelect;
export type InsertPhonebook = z.infer<typeof insertPhonebookSchema>;
export type PhonebookContact = typeof phonebookContacts.$inferSelect;
export type InsertPhonebookContact = z.infer<typeof insertPhonebookContactSchema>;
export type MediaUpload = typeof mediaUploads.$inferSelect;
export type InsertMediaUpload = z.infer<typeof insertMediaUploadSchema>;
export type Subscriber = typeof subscribers.$inferSelect;
export type InsertSubscriber = z.infer<typeof insertSubscriberSchema>;
export type CaptureSequence = typeof captureSequences.$inferSelect;
export type InsertCaptureSequence = z.infer<typeof insertCaptureSequenceSchema>;
export type CapturedData = typeof capturedData.$inferSelect;
export type InsertCapturedData = z.infer<typeof insertCapturedDataSchema>;

// Booking Scheduler Types
export type BookingService = typeof bookingServices.$inferSelect;
export type InsertBookingService = z.infer<typeof insertBookingServiceSchema>;
export type BookingDepartment = typeof bookingDepartments.$inferSelect;
export type InsertBookingDepartment = z.infer<typeof insertBookingDepartmentSchema>;
export type BookingStaff = typeof bookingStaff.$inferSelect;
export type InsertBookingStaff = z.infer<typeof insertBookingStaffSchema>;
export type BookingStaffSlot = typeof bookingStaffSlots.$inferSelect;
export type InsertBookingStaffSlot = z.infer<typeof insertBookingStaffSlotSchema>;
export type Booking = typeof bookings.$inferSelect;
export type InsertBooking = z.infer<typeof insertBookingSchema>;
export type UserBookingSettings = typeof userBookingSettings.$inferSelect;
export type BookingCustomField = typeof bookingCustomFields.$inferSelect;
export type InsertBookingCustomField = z.infer<typeof insertBookingCustomFieldSchema>;
export type BookingCustomFieldValue = typeof bookingCustomFieldValues.$inferSelect;
export type InsertBookingCustomFieldValue = z.infer<typeof insertBookingCustomFieldValueSchema>;
export type BookingShareLink = typeof bookingShareLinks.$inferSelect;
export type InsertBookingShareLink = typeof bookingShareLinks.$inferInsert;
export type WebChatLink = typeof webChatLinks.$inferSelect;
export type InsertWebChatLink = typeof webChatLinks.$inferInsert;
export type WebChatSession = typeof webChatSessions.$inferSelect;
export type InsertWebChatSession = typeof webChatSessions.$inferInsert;
export type WebChatMessage = typeof webChatMessages.$inferSelect;
export type InsertWebChatMessage = typeof webChatMessages.$inferInsert;

// PWA Push Notifications
export type PushSubscription = typeof pushSubscriptions.$inferSelect;
export type InsertPushSubscription = typeof pushSubscriptions.$inferInsert;
export type PushSubscriptionKeys = { p256dh: string; auth: string };
