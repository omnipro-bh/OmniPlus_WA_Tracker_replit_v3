import type { Channel } from "@shared/schema";
import { getWaiaConfig, sendMessage as waiaSend } from "../waia";
import type {
  MessagingProvider,
  OutboundMessage,
  TemplateMessage,
  InteractiveMessage,
} from "./types";

/** Normalize a phone to WAIA `to` form: digits only, country code. */
function normalizePhone(to: string): string {
  return (to || "").replace(/[^0-9]/g, "");
}

/** WAIA/Meta fetch the file themselves, so the link must be absolute. */
function absoluteMediaUrl(url: string): string {
  if (!url) return url;
  if (/^https?:\/\//i.test(url)) return url;
  const origin = process.env.APP_ORIGIN || "https://wt.omniplus-bh.com";
  return `${origin}${url.startsWith("/") ? "" : "/"}${url}`;
}

function filenameFromUrl(url: string): string | undefined {
  try {
    const name = new URL(url, "https://placeholder.local").pathname.split("/").pop();
    return name ? decodeURIComponent(name) : undefined;
  } catch {
    return undefined;
  }
}

function mediaType(message: Extract<OutboundMessage, { kind: "media" }>): "image" | "video" | "audio" | "document" {
  const declared = (message.mediaType || "").toLowerCase();
  if (declared.includes("document") || declared.includes("file")) return "document";
  if (declared.includes("video")) return "video";
  if (declared.includes("audio")) return "audio";
  const ext = (message.media || "").split("?")[0].split(".").pop()?.toLowerCase() || "";
  if (["mp4", "3gp", "3gpp", "mov"].includes(ext)) return "video";
  if (["mp3", "ogg", "opus", "m4a", "aac", "amr"].includes(ext)) return "audio";
  if (["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt"].includes(ext)) return "document";
  return "image";
}

/** Map the app's interactive shape to Meta's interactive object. */
function mapInteractive(msg: InteractiveMessage): Record<string, unknown> {
  const { header, body, footer, action, media } = msg;
  const bodyText = body?.text || "";

  if (msg.type === "list") {
    return {
      type: "interactive",
      interactive: {
        type: "list",
        ...(header ? { header: { type: "text", text: header.text.slice(0, 60) } } : {}),
        body: { text: bodyText },
        ...(footer ? { footer: { text: footer.text.slice(0, 60) } } : {}),
        action: {
          button: (action?.list?.label || "Choose option").slice(0, 20),
          sections: (action?.list?.sections || []).map((s) => ({
            title: s.title.slice(0, 24),
            rows: s.rows.map((r) => ({
              id: r.id.slice(0, 200),
              title: r.title.slice(0, 24),
              ...(r.description ? { description: r.description.slice(0, 72) } : {}),
            })),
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
      type: "interactive",
      interactive: {
        type: "cta_url",
        ...(header ? { header: { type: "text", text: header.text.slice(0, 60) } } : {}),
        body: { text: bodyText },
        ...(footer ? { footer: { text: footer.text.slice(0, 60) } } : {}),
        action: {
          name: "cta_url",
          parameters: { display_text: urlButton.title.slice(0, 20), url: urlButton.url },
        },
      },
    };
  }

  // Reply buttons (optionally with an image header)
  if (replyButtons.length) {
    return {
      type: "interactive",
      interactive: {
        type: "button",
        ...(media
          ? { header: { type: "image", image: { link: absoluteMediaUrl(media) } } }
          : header
            ? { header: { type: "text", text: header.text.slice(0, 60) } }
            : {}),
        body: { text: bodyText },
        ...(footer ? { footer: { text: footer.text.slice(0, 60) } } : {}),
        action: {
          buttons: replyButtons.slice(0, 3).map((b) => ({
            type: "reply",
            reply: { id: b.id.slice(0, 256), title: b.title.slice(0, 20) },
          })),
        },
      },
    };
  }

  // Call / copy-code buttons are not supported by Meta's interactive object.
  if (callButton) {
    return { type: "text", text: { body: `${bodyText}\n${callButton.title}: ${callButton.phone_number}` } };
  }

  return { type: "text", text: { body: bodyText } };
}

export const waiaProvider: MessagingProvider = {
  id: "waia",

  async sendMessage(channel: Channel, to: string, message: OutboundMessage) {
    const cfg = await getWaiaConfig();
    if (!cfg.apiKey) throw new Error("Connection service is not configured");

    const connectionId = channel.waiaConnectionId;
    if (!connectionId) throw new Error("Channel is not connected (missing connection id)");

    const recipient = normalizePhone(to);
    if (!recipient) throw new Error("A valid recipient phone number is required");

    switch (message.kind) {
      case "text":
        return await waiaSend(cfg, {
          connectionId,
          to: recipient,
          type: "text",
          text: { body: message.body },
        });

      case "media": {
        const type = mediaType(message);
        const link = absoluteMediaUrl(message.media);
        const payload: any = { connectionId, to: recipient, type };
        if (type === "audio") {
          payload.audio = { link };
        } else if (type === "video") {
          payload.video = { link, ...(message.caption ? { caption: message.caption } : {}) };
        } else if (type === "document") {
          payload.document = {
            link,
            ...(message.caption ? { caption: message.caption } : {}),
            ...(filenameFromUrl(link) ? { filename: filenameFromUrl(link) } : {}),
          };
        } else {
          payload.image = { link, ...(message.caption ? { caption: message.caption } : {}) };
        }
        return await waiaSend(cfg, payload);
      }

      case "location": {
        // WAIA's public send API documents text/media/interactive/template.
        // A maps link keeps location nodes working without a raw Meta payload.
        const label = message.name || "Location";
        const link = `https://maps.google.com/?q=${message.latitude},${message.longitude}`;
        return await waiaSend(cfg, {
          connectionId,
          to: recipient,
          type: "text",
          text: { body: `${label}: ${link}` },
        });
      }

      case "interactive": {
        const mapped = mapInteractive(message);
        return await waiaSend(cfg, { connectionId, to: recipient, ...(mapped as any) });
      }

      case "carousel":
        throw new Error("Carousels require an approved template (sendTemplate)");

      case "node":
        return await this.sendMessage(channel, to, nodeToOutbound(message.nodeType, message.config));

      default:
        throw new Error("Unsupported outbound message kind");
    }
  },

  async sendTemplate(channel: Channel, to: string, template: TemplateMessage) {
    const cfg = await getWaiaConfig();
    if (!cfg.apiKey) throw new Error("Connection service is not configured");

    const connectionId = channel.waiaConnectionId;
    if (!connectionId) throw new Error("Channel is not connected (missing connection id)");

    const recipient = normalizePhone(to);

    // WAIA has no "Direct Send" path; a free-form text is the closest match and
    // only works inside Meta's 24h service window.
    if (template.utilityText) {
      return await waiaSend(cfg, {
        connectionId,
        to: recipient,
        type: "text",
        text: { body: template.utilityText },
      });
    }

    const components: any[] = [];
    if (template.params?.length) {
      components.push({
        type: "body",
        parameters: template.params.map((text) => ({ type: "text", text })),
      });
    }
    if (template.cards?.length) {
      components.push({
        type: "carousel",
        cards: template.cards.map((card) => ({
          card_index: card.cardIndex,
          components: [
            {
              type: "body",
              parameters: (card.params || []).map((text) => ({ type: "text", text })),
            },
          ],
        })),
      });
    }

    return await waiaSend(cfg, {
      connectionId,
      to: recipient,
      type: "template",
      template: { name: template.name, language: template.language, components },
    });
  },

  async handleWebhook(payload: unknown): Promise<unknown> {
    // The route (`POST /webhooks/waia`) verifies the signature, dedupes and
    // writes to the DB; this method only normalizes the envelope.
    const p = payload as any;
    return {
      event: p?.type ?? null,
      externalId: p?.connection?.externalId ?? null,
      connectionId: p?.connection?.id ?? null,
      data: p?.data ?? null,
      test: p?.type === "webhook.test",
    };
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

  throw new Error(`Unsupported node type: ${nodeType}`);
}
