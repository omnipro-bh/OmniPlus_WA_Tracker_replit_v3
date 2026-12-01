/**
 * Normalized view of a Coexistence (WAIA) number's Meta health. Built on the
 * server from `GET /v1/connections/{id}/sending-status` + the connection view,
 * and consumed by the Channels page. Shared so client and server agree.
 */

export type WaiaHealthTone = "success" | "warning" | "error" | "muted";

export interface WaiaMetaHealth {
  connectionStatus: string;
  canSend: string;
  canSendReason: string | null;

  qualityRating: string;
  qualityLabel: string;
  qualityTone: WaiaHealthTone;

  messagingLimit: {
    tier: string;
    dailyLimit: number | "unlimited" | "unknown";
    /** Human label, e.g. "250 / day" or "Unlimited". */
    label: string;
  };

  businessVerification: {
    status: string;
    raw: string | null;
    label: string;
    tone: WaiaHealthTone;
  };

  displayName: {
    /** Meta's raw name status (APPROVED, PENDING_REVIEW, …). */
    status: string;
    approvalPending: boolean | null;
    label: string;
    tone: WaiaHealthTone;
  };

  accountReviewStatus: string;

  payment: {
    status: string;
    owner: string | null;
    label: string;
    tone: WaiaHealthTone;
    recentRejection: { code?: number; since?: string } | null;
  };

  reasonCodes: number[];
  lastSendError: Record<string, unknown> | null;
  readAt: string | null;
  wabaId: string | null;

  /** Direct links to the matching Meta Business Manager pages. */
  links: {
    paymentSettings: string;
    businessVerification: string;
    templates: string;
    numbers: string;
  };
}
