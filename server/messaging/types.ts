import type { Channel } from "@shared/schema";

/**
 * Provider abstraction for outbound messaging.
 *
 * `whapi` is the QR-based transport; `waia` is the WhatsApp Coexistence
 * transport. Call sites route every outbound send through
 * `MessagingProvider.sendMessage`, so adding a provider never touches business
 * logic in `routes.ts`.
 */

export type ProviderId = "whapi" | "waia";

// ---------------------------------------------------------------------------
// Outbound message shapes. These mirror the existing Whapi send payloads
// (server/whapi.ts) 1:1, with the recipient (`to`) lifted out into the
// `sendMessage(channel, to, message)` signature so a provider can re-map it.
// ---------------------------------------------------------------------------

export interface InteractiveButton {
  type: string;
  title: string;
  id: string;
  phone_number?: string;
  url?: string;
  copy_code?: string;
}

export interface InteractiveAction {
  buttons?: InteractiveButton[];
  list?: {
    sections: Array<{
      title: string;
      rows: Array<{ id: string; title: string; description?: string }>;
    }>;
    label: string;
  };
}

export interface TextMessage {
  kind: "text";
  body: string;
  /** Message ID to edit in place. */
  edit?: string;
}

export interface InteractiveMessage {
  kind: "interactive";
  header?: { text: string };
  body: { text: string };
  footer?: { text: string };
  action?: InteractiveAction;
  type: string;
  media?: string;
  no_encode?: boolean;
}

export interface MediaMessage {
  kind: "media";
  media: string;
  caption?: string;
  mediaType?: string;
  /** Message ID to edit in place (caption only). */
  edit?: string;
}

export interface LocationMessage {
  kind: "location";
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
}

export interface PollMessage {
  kind: "poll";
  title: string;
  options: string[];
  count?: number;
}

export interface EventMessage {
  kind: "event";
  title: string;
  description?: string;
  startTime: number;
  endTime?: number;
  degreesLatitude?: number;
  degreesLongitude?: number;
  locationName?: string;
  locationAddress?: string;
  /** Message ID of the event to edit in place. */
  edit?: string;
}

/** A shared contact card, rendered by WhatsApp as a vCard attachment. */
export interface ContactMessage {
  kind: "contact";
  name: string;
  /** Recipient contact phone, digits with country code. */
  phone: string;
  vcard?: string;
}

/** One item from the channel's WhatsApp Business catalog. */
export interface ProductMessage {
  kind: "product";
  /** Provider product id from the catalog. */
  productId: string;
  /** Optional catalog id when the account exposes more than one. */
  catalogId?: string;
}

export interface CarouselMessage {
  kind: "carousel";
  body: { text: string };
  cards: Array<{
    id: string;
    media: { media: string };
    text: string;
    buttons: Array<{ type: string; title: string; id: string; url?: string }>;
  }>;
}

/** Workflow node dispatch (delegates to `buildAndSendNodeMessage`). */
export interface NodeMessage {
  kind: "node";
  nodeType: string;
  config: any;
}

export type OutboundMessage =
  | TextMessage
  | InteractiveMessage
  | MediaMessage
  | LocationMessage
  | PollMessage
  | EventMessage
  | ContactMessage
  | ProductMessage
  | CarouselMessage
  | NodeMessage;

/** Template (HSM) send — used to open business-initiated conversations. */
export interface TemplateMessage {
  name: string;
  language: string;
  params?: string[];
  /** Carousel per-card body variables. */
  cards?: Array<{ cardIndex: number; params?: string[] }>;
  /** Utility text fallback when no approved template is available. */
  utilityText?: string;
}

/**
 * A messaging provider. `sendMessage` is the unified outbound entry point;
 * `sendTemplate` and `handleWebhook` complete the contract implemented by the
 * Coexistence transport.
 */
export interface MessagingProvider {
  readonly id: ProviderId;
  sendMessage(channel: Channel, to: string, message: OutboundMessage): Promise<any>;
  sendTemplate(channel: Channel, to: string, template: TemplateMessage): Promise<any>;
  handleWebhook(payload: unknown): Promise<unknown>;
}
