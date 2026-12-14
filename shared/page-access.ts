/**
 * Every page that can be gated by the Page Access matrix.
 *
 * One list, used by the plan editor, the per-user override drawer and the server
 * resolver (`server/page-access.ts`), so a page can never be gated in one place
 * and silently ignored in another.
 */
export const PAGE_ACCESS_ITEMS: Array<{ key: string; label: string }> = [
  { key: "dashboard", label: "Dashboard" },
  { key: "channels", label: "Channels" },
  { key: "inbox", label: "Inbox" },
  { key: "contacts", label: "Contacts" },
  { key: "newsletters", label: "Broadcast Channels" },
  { key: "safetyMeter", label: "Safety Meter" },
  { key: "send", label: "Send" },
  { key: "templates", label: "Templates" },
  { key: "metaTemplates", label: "Meta Templates" },
  { key: "workflows", label: "Workflows" },
  { key: "aiStudio", label: "AI Studio" },
  { key: "phonebooks", label: "Phonebooks" },
  { key: "subscribers", label: "Subscribers" },
  { key: "outbox", label: "Outbox" },
  { key: "logs", label: "Workflow Logs" },
  { key: "bulkLogs", label: "Bulk Logs" },
  { key: "labelLogs", label: "Label Logs" },
  { key: "captureList", label: "Data Capture" },
  { key: "bookingScheduler", label: "Booking Scheduler" },
  { key: "pricing", label: "Pricing" },
  { key: "settings", label: "Settings" },
  { key: "team", label: "Team" },
  { key: "admin", label: "Admin" },
  { key: "balances", label: "Balances" },
  { key: "whapiSettings", label: "WHAPI Settings" },
  { key: "coexistenceSettings", label: "Coexistence Settings" },
];

/** Just the keys, in the same order. */
export const PAGE_ACCESS_KEYS: string[] = PAGE_ACCESS_ITEMS.map((item) => item.key);
