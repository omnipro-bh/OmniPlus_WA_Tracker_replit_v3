import type { Channel } from "@shared/schema";
import {
  sendTextMessage,
  sendInteractiveMessage,
  sendMediaMessage,
  sendLocationMessage,
  sendPollMessage,
  sendEventMessage,
  sendContactMessage,
  sendWhapiProduct,
  buildVcard,
  sendCarouselMessage,
  buildAndSendNodeMessage,
} from "../whapi";
import type { MessagingProvider, OutboundMessage } from "./types";

/**
 * Whapi transport adapter. Delegates each `sendMessage` kind to the existing
 * `server/whapi.ts` senders with byte-identical payloads (Phase 0 is a pure
 * refactor — no behaviour change).
 */
export const whapiProvider: MessagingProvider = {
  id: "whapi",

  async sendMessage(channel: Channel, to: string, message: OutboundMessage) {
    const token = channel.whapiChannelToken;
    if (!token) {
      throw new Error(
        "Channel token is required but was not found. Please ensure the channel has a valid token."
      );
    }

    switch (message.kind) {
      case "text":
        return await sendTextMessage(token, { to, body: message.body, edit: message.edit });

      case "interactive": {
        const { kind: _kind, ...payload } = message;
        return await sendInteractiveMessage(token, { to, ...payload });
      }

      case "media":
        return await sendMediaMessage(token, {
          to,
          media: message.media,
          caption: message.caption,
          mediaType: message.mediaType,
          edit: message.edit,
        });

      case "location":
        return await sendLocationMessage(token, {
          to,
          latitude: message.latitude,
          longitude: message.longitude,
          name: message.name,
          address: message.address,
        });

      case "poll":
        return await sendPollMessage(token, {
          to,
          title: message.title,
          options: message.options,
          count: message.count,
        });

      case "event":
        return await sendEventMessage(token, {
          to,
          title: message.title,
          description: message.description,
          startTime: message.startTime,
          endTime: message.endTime,
          degreesLatitude: message.degreesLatitude,
          degreesLongitude: message.degreesLongitude,
          locationName: message.locationName,
          locationAddress: message.locationAddress,
          edit: message.edit,
        });

      case "contact":
        return await sendContactMessage(token, {
          to,
          name: message.name,
          vcard: message.vcard ?? buildVcard(message.name, message.phone),
        });

      case "product":
        return await sendWhapiProduct(token, {
          to,
          productId: message.productId,
          catalogId: message.catalogId,
        });

      case "carousel":
        return await sendCarouselMessage(token, {
          to,
          body: message.body,
          cards: message.cards,
        });

      case "node":
        return await buildAndSendNodeMessage(channel, to, message.nodeType, message.config);

      default:
        throw new Error(`Unsupported outbound message kind`);
    }
  },

  async sendTemplate() {
    // Whapi has no template (HSM) send path in this codebase.
    throw new Error("Whapi provider does not support template sends");
  },

  async handleWebhook() {
    // Whapi webhooks are handled by the existing /webhooks/whapi/* and
    // /webhooks/bulk/* routes in routes.ts.
    throw new Error("Whapi provider handles webhooks via legacy routes; handleWebhook is not wired");
  },
};
