import type { Channel } from "@shared/schema";
import type { MessagingProvider, OutboundMessage, TemplateMessage } from "./types";
import { whapiProvider } from "./whapi";
import { zernioProvider } from "./zernio";

/**
 * Provider registry + dispatch helpers. Call sites use these instead of
 * importing `./whapi` directly, so a second provider (Zernio) can be selected
 * by `channels.provider` with no change to business logic.
 */
const providers: Record<string, MessagingProvider> = {
  whapi: whapiProvider,
  zernio: zernioProvider,
};

export function getProvider(channel: Channel): MessagingProvider {
  const id = channel.provider ?? "whapi";
  const provider = providers[id];
  if (!provider) {
    throw new Error(`No messaging provider registered for "${id}"`);
  }
  return provider;
}

export function sendMessage(channel: Channel, to: string, message: OutboundMessage) {
  return getProvider(channel).sendMessage(channel, to, message);
}

export function sendTemplate(channel: Channel, to: string, template: TemplateMessage) {
  return getProvider(channel).sendTemplate(channel, to, template);
}

export function handleWebhook(channel: Channel, payload: unknown) {
  return getProvider(channel).handleWebhook(payload);
}
