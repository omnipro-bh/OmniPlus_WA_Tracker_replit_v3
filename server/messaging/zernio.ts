import type { Channel } from "@shared/schema";
import {
  getZernioConfig,
  createConversation,
  sendConversationMessage,
  listConversations,
} from "../zernio";
import type {
  MessagingProvider,
  OutboundMessage,
  TemplateMessage,
  InteractiveMessage,
} from "./types";

/** Normalize a phone to Zernio `participantId` form: digits only, country code. */
function normalizePhone(to: string): string {
  return (to || "").replace(/[^0-9]/g, "");
}

function mapInteractive(msg: InteractiveMessage): Record<string, unknown> {
  const { header, body, footer, action, media } = msg;

  // List message
  if (msg.type === "list") {
    return {
      message: body?.text,
      interactive: {
        type: "list",
        header: header ? { type: "text", text: header.text } : undefined,
        body: { text: body?.text || "" },
        footer: footer ? { text: footer.text } : undefined,
        action: {
          button: action?.list?.label || "Choose option",
          sections: (action?.list?.sections || []).map((s) => ({
            title: s.title,
            rows: s.rows,
          })),
        },
      },
    };
  }

  const buttons = action?.buttons || [];
  const urlButton = buttons.find((b) => b.url);
  const callButton = buttons.find((b) => b.phone_number);
  const replyButtons = buttons.filter((b) => !b.url && !b.phone_number && !b.copy_code);

  // Single URL button → CTA URL
  if (urlButton && buttons.length === 1) {
    return {
      message: body?.text,
      interactive: {
        type: "cta_url",
        header: header ? { type: "text", text: header.text } : undefined,
        body: { text: body?.text || "" },
        footer: footer ? { text: footer.text } : undefined,
        action: {
          name: "cta_url",
          parameters: { display_text: urlButton.title, url: urlButton.url },
        },
      },
    };
  }

  // Media header + reply buttons (image_buttons / video_buttons)
  if (media && replyButtons.length) {
    return {
      message: body?.text,
      attachmentUrl: media,
      attachmentType: "image",
      buttons: replyButtons.map((b) => ({ type: "postback", title: b.title, payload: b.id })),
    };
  }

  // Plain reply buttons
  if (replyButtons.length) {
    return {
      message: body?.text,
      buttons: replyButtons.map((b) => ({ type: "postback", title: b.title, payload: b.id })),
    };
  }

  // Call button or copy-code button: not supported by Zernio's flat reply shape yet
  if (callButton) {
    throw new Error("Zernio: call buttons are not supported yet (use a template)");
  }

  // Fallback: text only
  return { message: body?.text };
}

async function findConversationId(
  apiKey: string,
  accountId: string,
  to: string
): Promise<string | null> {
  const conversations = await listConversations(apiKey, accountId);
  const target = normalizePhone(to);
  const match = conversations.find(
    (c) => c?.participantId && normalizePhone(c.participantId) === target
  );
  return match?.id ?? null;
}

export const zernioProvider: MessagingProvider = {
  id: "zernio",

  async sendMessage(channel: Channel, to: string, message: OutboundMessage) {
    const { apiKey } = await getZernioConfig();
    if (!apiKey) throw new Error("Zernio API key is not configured");

    const accountId = channel.zernioAccountId;
    if (!accountId) throw new Error("Channel is not connected to Zernio (missing account id)");

    const participantId = normalizePhone(to);

    switch (message.kind) {
      case "text":
        return await createConversation(apiKey, {
          accountId,
          participantId,
          message: message.body,
        });

      case "media": {
        const conversationId = await findConversationId(apiKey, accountId, participantId);
        if (!conversationId) {
          throw new Error("Zernio: cannot send media to a contact with no open conversation");
        }
        return await sendConversationMessage(apiKey, conversationId, {
          accountId,
          attachmentUrl: message.media,
          attachmentType: (message.mediaType === "Document" ? "file" : "image"),
          attachmentName: message.mediaType === "Document" ? undefined : undefined,
        });
      }

      case "location": {
        const conversationId = await findConversationId(apiKey, accountId, participantId);
        if (!conversationId) {
          throw new Error("Zernio: cannot send a location to a contact with no open conversation");
        }
        return await sendConversationMessage(apiKey, conversationId, {
          accountId,
          location: {
            latitude: message.latitude,
            longitude: message.longitude,
            name: message.name,
            address: message.address,
          },
        });
      }

      case "interactive": {
        const mapped = mapInteractive(message);
        const conversationId = await findConversationId(apiKey, accountId, participantId);
        if (conversationId) {
          return await sendConversationMessage(apiKey, conversationId, { accountId, ...mapped });
        }
        // No open conversation: fall back to the body text as a session message.
        const bodyText = message.body?.text || "";
        return await createConversation(apiKey, { accountId, participantId, message: bodyText });
      }

      case "carousel":
        throw new Error("Zernio: carousels require an approved template (sendTemplate)");

      case "node":
        return await this.sendMessage(channel, to, nodeToOutbound(message.nodeType, message.config));

      default:
        throw new Error(`Unsupported outbound message kind`);
    }
  },

  async sendTemplate(channel: Channel, to: string, template: TemplateMessage) {
    const { apiKey } = await getZernioConfig();
    if (!apiKey) throw new Error("Zernio API key is not configured");

    const accountId = channel.zernioAccountId;
    if (!accountId) throw new Error("Channel is not connected to Zernio (missing account id)");

    const participantId = normalizePhone(to);

    // Direct Send utility message (outside the 24h window, no pre-approved template)
    if ((template as any).utilityText) {
      return await createConversation(apiKey, {
        accountId,
        participantId,
        message: (template as any).utilityText,
        category: "utility",
      });
    }

    // Approved template (including carousel via templateCards)
    return await createConversation(apiKey, {
      accountId,
      participantId,
      templateName: template.name,
      templateLanguage: template.language,
      templateParams: template.params,
      ...((template as any).cards ? { templateCards: (template as any).cards } : {}),
    });
  },

  async handleWebhook(payload: unknown): Promise<unknown> {
    // Normalize a Zernio webhook payload into a provider-agnostic event. The
    // route (`POST /webhooks/zernio`) performs signature verification, dedupe,
    // tenant resolution and the actual DB writes; this method just normalizes.
    const p = payload as any;
    const event = p?.event;
    const profiles = Array.isArray(p?.profiles) ? p.profiles : [];
    const externalId = profiles[0]?.externalId ?? null;
    const account = p?.account ?? null;
    const message = p?.message ?? null;

    const base = {
      event,
      externalId,
      accountId: account?.accountId ?? account?.id ?? null,
      test: p?.test === true,
    };

    if (event === "account.connected" || event === "account.disconnected") {
      return {
        ...base,
        type: event === "account.connected" ? "account.connected" : "account.disconnected",
        account,
      };
    }

    if (event === "message.received" || event === "message.sent") {
      const direction = message?.direction ?? (event === "message.sent" ? "outgoing" : "incoming");
      const standby = message?.metadata?.standby === true || p?.metadata?.standby === true;
      const interactiveType = message?.metadata?.interactiveType ?? p?.metadata?.interactiveType ?? null;
      const interactiveId = message?.metadata?.interactiveId ?? p?.metadata?.interactiveId ?? null;
      return {
        ...base,
        type: event,
        direction,
        standby,
        message,
        interactiveType,
        interactiveId,
      };
    }

    return { ...base, type: event };
  },
};

function nodeToOutbound(nodeType: string, config: any): OutboundMessage {
  if (nodeType === "message.text") {
    return { kind: "text", body: config.text || "No message" };
  }
  if (nodeType === "input.text") {
    return { kind: "text", body: config.prompt || "Please type your response." };
  }
  if (nodeType === "message.media") {
    return {
      kind: "media",
      media: config.mediaUrl || "",
      caption: config.caption,
      mediaType: config.mediaType || "Document",
    };
  }
  if (nodeType === "message.location") {
    return {
      kind: "location",
      latitude: parseFloat(config.latitude) || 0,
      longitude: parseFloat(config.longitude) || 0,
      name: config.name,
      address: config.address,
    };
  }

  const interactiveNodes = new Set([
    "quickReply",
    "quickReplyImage",
    "quickReplyVideo",
    "listMessage",
    "buttons",
    "callButton",
    "urlButton",
    "copyButton",
  ]);

  if (interactiveNodes.has(nodeType)) {
    const payload: any = { type: "button" };
    if (config.headerText) payload.header = { text: config.headerText };
    payload.body = { text: config.bodyText || "No message" };
    if (config.footerText) payload.footer = { text: config.footerText };

    if (nodeType === "listMessage") {
      const sections = (config.sections || []).map((section: any) => ({
        title: section.title || "Options",
        rows: (section.rows || [])
          .filter((row: any) => row.title && row.id)
          .map((row: any) => ({ id: row.id, title: row.title, description: row.description || "" })),
      }));
      payload.type = "list";
      payload.action = { list: { sections, label: config.buttonLabel || "Choose option" } };
    } else {
      const buttons = (config.buttons || [])
        .filter((btn: any) => btn.title && btn.id)
        .map((btn: any) => {
          if (btn.kind === "phone_number" || btn.type === "call") {
            return { type: "call", title: btn.title, id: btn.id, phone_number: btn.phone_number || btn.value };
          }
          if (btn.kind === "url" || btn.type === "url") {
            return { type: "url", title: btn.title, id: btn.id, url: btn.url || btn.value };
          }
          return { type: "quick_reply", title: btn.title, id: btn.id };
        });
      payload.action = { buttons };
      if (nodeType === "quickReplyImage" || nodeType === "quickReplyVideo") {
        payload.media = config.mediaUrl;
      }
      if (nodeType === "quickReplyVideo") payload.no_encode = true;
    }

    return { kind: "interactive", ...payload };
  }

  throw new Error(`Unsupported node type for Zernio: ${nodeType}`);
}
