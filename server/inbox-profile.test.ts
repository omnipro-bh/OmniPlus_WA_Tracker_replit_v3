import { test } from "node:test";
import assert from "node:assert";

// server/inbox-sync.ts → server/db.ts throws at import unless DATABASE_URL is
// set. Set a dummy (the pool is lazy and these tests never query).
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5432/test";

const { profileUnavailableMessage } = await import("./inbox-sync");

test("profileUnavailableMessage gives neutral group/contact explanations", () => {
  const groupQuota = profileUnavailableMessage("group", 402, false);
  assert.equal(groupQuota.reason, "quota");
  assert.match(groupQuota.message, /^Group info unavailable from provider/);
  assert.equal(groupQuota.message.includes("WHAPI"), false);

  const contactQuota = profileUnavailableMessage("contact", 402, false);
  assert.equal(contactQuota.reason, "quota");
  assert.match(contactQuota.message, /^Contact profile unavailable from provider/);

  const contactHidden = profileUnavailableMessage("contact", 404, false);
  assert.equal(contactHidden.reason, "not_found");
  assert.match(contactHidden.message, /^Contact profile unavailable from provider/);

  const groupEmpty = profileUnavailableMessage("group", null, true);
  assert.equal(groupEmpty.reason, "empty");
  assert.match(groupEmpty.message, /^Group info unavailable from provider/);

  const transport = profileUnavailableMessage("contact", null, false);
  assert.equal(transport.reason, "transport");
  assert.match(transport.message, /^Contact profile unavailable from provider/);

  const rate = profileUnavailableMessage("contact", 429, false);
  assert.equal(rate.reason, "rate_limited");
  assert.match(rate.message, /^Contact profile unavailable from provider/);
});
