import { test } from "node:test";
import assert from "node:assert";
import {
  WAIA_NEUTRAL_BILLING_MESSAGE,
  isWaiaBillingError,
  publicProviderErrorText,
} from "@shared/waia-white-label";

test("isWaiaBillingError recognises trial/billing/plan provider text", () => {
  assert.equal(
    isWaiaBillingError(
      "Your free trial ended on 2026-12-12. Sending is paused. Add a plan: https://app.waiaconnect.com/app/billing"
    ),
    true
  );
  assert.equal(isWaiaBillingError("Your trial has ended"), true);
  assert.equal(isWaiaBillingError("Billing issue: payment method declined"), true);
  assert.equal(isWaiaBillingError("subscription expired"), true);
  assert.equal(isWaiaBillingError("Message undelivered: recipient is not on WhatsApp"), false);
  assert.equal(isWaiaBillingError(""), false);
  assert.equal(isWaiaBillingError(null), false);
});

test("publicProviderErrorText replaces billing text with the neutral message", () => {
  const raw =
    "Your free trial ended on 2026-12-12. Sending is paused. Add a plan: https://app.waiaconnect.com/app/billing";
  assert.equal(publicProviderErrorText(raw), WAIA_NEUTRAL_BILLING_MESSAGE);
});

test("publicProviderErrorText scrubs provider brand from non-billing errors", () => {
  const out = publicProviderErrorText("WAIA rejected the message");
  assert.equal(out, "the messaging service rejected the message");
  assert.equal(/\bWAIA\b/.test(out!), false);
});

test("any provider URL collapses to the neutral message", () => {
  // A link on its own carries no useful user-facing meaning and would leak the
  // provider, so the whole message becomes neutral.
  assert.equal(
    publicProviderErrorText("See https://app.waiaconnect.com/app/help"),
    WAIA_NEUTRAL_BILLING_MESSAGE
  );
});

test("publicProviderErrorText passes null through and never returns empty", () => {
  assert.equal(publicProviderErrorText(null), null);
  assert.equal(publicProviderErrorText(undefined), null);
  assert.equal(publicProviderErrorText("   "), null);
  // A provider URL is treated as billing/vendor text and neutralized.
  assert.equal(
    publicProviderErrorText("https://app.waiaconnect.com/app/billing"),
    WAIA_NEUTRAL_BILLING_MESSAGE
  );
});
