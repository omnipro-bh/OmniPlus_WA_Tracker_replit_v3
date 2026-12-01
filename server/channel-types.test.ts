import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_ALLOWED_CHANNEL_TYPES,
  normalizeAllowedChannelTypes,
  planAllowsProvider,
  channelTypesSummary,
  channelTypeUpgradeMessage,
} from "../shared/channel-types";

test("normalizeAllowedChannelTypes falls back to whapi for missing/empty/invalid values", () => {
  assert.deepEqual(normalizeAllowedChannelTypes(undefined), ["whapi"]);
  assert.deepEqual(normalizeAllowedChannelTypes(null), ["whapi"]);
  assert.deepEqual(normalizeAllowedChannelTypes([]), ["whapi"]);
  assert.deepEqual(normalizeAllowedChannelTypes("waia"), ["whapi"]);
  assert.deepEqual(normalizeAllowedChannelTypes({ waia: true }), ["whapi"]);
  assert.deepEqual(normalizeAllowedChannelTypes([""]), ["whapi"]);
  assert.deepEqual(normalizeAllowedChannelTypes(["whatsapp"]), ["whapi"]);
  assert.deepEqual(DEFAULT_ALLOWED_CHANNEL_TYPES, ["whapi"]);
});

test("normalizeAllowedChannelTypes keeps known providers in canonical order", () => {
  assert.deepEqual(normalizeAllowedChannelTypes(["waia"]), ["waia"]);
  assert.deepEqual(normalizeAllowedChannelTypes(["whapi"]), ["whapi"]);
  assert.deepEqual(normalizeAllowedChannelTypes(["waia", "whapi"]), ["whapi", "waia"]);
  assert.deepEqual(normalizeAllowedChannelTypes(["WHAPI", " Waia "]), ["whapi", "waia"]);
  // Unknown entries are dropped, known ones survive.
  assert.deepEqual(normalizeAllowedChannelTypes(["waia", "zernio"]), ["waia"]);
  // Duplicates collapse.
  assert.deepEqual(normalizeAllowedChannelTypes(["whapi", "whapi"]), ["whapi"]);
});

test("planAllowsProvider gates creation by provider", () => {
  assert.equal(planAllowsProvider({ allowedChannelTypes: ["whapi"] }, "whapi"), true);
  assert.equal(planAllowsProvider({ allowedChannelTypes: ["whapi"] }, "waia"), false);

  assert.equal(planAllowsProvider({ allowedChannelTypes: ["waia"] }, "whapi"), false);
  assert.equal(planAllowsProvider({ allowedChannelTypes: ["waia"] }, "waia"), true);

  assert.equal(planAllowsProvider({ allowedChannelTypes: ["whapi", "waia"] }, "whapi"), true);
  assert.equal(planAllowsProvider({ allowedChannelTypes: ["whapi", "waia"] }, "waia"), true);

  // Backwards compatibility: no value means QR only.
  assert.equal(planAllowsProvider({}, "whapi"), true);
  assert.equal(planAllowsProvider({}, "waia"), false);
  assert.equal(planAllowsProvider(null, "whapi"), true);
  assert.equal(planAllowsProvider(undefined, "waia"), false);
});

test("channelTypesSummary produces the pricing labels", () => {
  assert.equal(channelTypesSummary(["whapi"]), "QR only");
  assert.equal(channelTypesSummary(["waia"]), "Coexistence only");
  assert.equal(channelTypesSummary(["whapi", "waia"]), "Both");
  assert.equal(channelTypesSummary(null), "QR only");
});

test("channelTypeUpgradeMessage never leaks the provider's brand name", () => {
  const waiaMessage = channelTypeUpgradeMessage("waia");
  const whapiMessage = channelTypeUpgradeMessage("whapi");
  assert.match(waiaMessage, /WhatsApp Coexistence channels/);
  assert.match(waiaMessage, /Please upgrade/);
  assert.match(whapiMessage, /QR channels/);
  // White-label: the vendor name must never reach an end user.
  assert.equal(/waia/i.test(waiaMessage.replace("WhatsApp", "")), false);
});
