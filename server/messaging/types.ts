import type { Channel } from "@shared/schema";

/**
 * Provider abstraction for outbound messaging (Phase 0).
 *
 * `whapi` is the only transport today; `zernio` lands in Phase 1. Call sites
 * route every outbound send through `MessagingProvider.sendMessage`, so adding a
 * second provider never touches business logic in `routes.ts`.
 */

export type ProviderId = "whapi" | "zernio";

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
}

export interface LocationMessage {
  kind: "location";
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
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
  | CarouselMessage
  | NodeMessage;

/** Template (HSM) send — used to open business-initiated conversations. */
export interface TemplateMessage {
  name: string;
  language: string;
  params?: string[];
  /** Carousel per-card body variables (Zernio templateCards). */
  cards?: Array<{ cardIndex: number; params?: string[] }>;
  /** Direct Send utility message (outside 24h window, no approved template). */
  utilityText?: string;
}

/**
 * A messaging provider. `sendMessage` is the unified outbound entry point;
 * `sendTemplate` and `handleWebhook` complete the contract that the Zernio
 * provider implements in Phase 1.
 */
export interface MessagingProvider {
  readonly id: ProviderId;
  sendMessage(channel: Channel, to: string, message: OutboundMessage): Promise<any>;
  sendTemplate(channel: Channel, to: string, template: TemplateMessage): Promise<any>;
  handleWebhook(payload: unknown): Promise<unknown>;
}
