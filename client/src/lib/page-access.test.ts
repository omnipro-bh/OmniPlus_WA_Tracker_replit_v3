import test from "node:test";
import assert from "node:assert/strict";

import { bypassesPageAccess, hasAiStudioPageAccess } from "./page-access";

const admin = { role: "admin" } as any;
const adminWithOverrides = {
  role: "admin",
  hasPageAccessOverrides: true,
  effectivePageAccess: { aiStudio: false },
} as any;
const planUser = (aiStudio: boolean, legacy = false) =>
  ({
    role: "user",
    aiStudioAccess: legacy,
    effectivePageAccess: { aiStudio },
  }) as any;

test("hasAiStudioPageAccess: no user is denied", () => {
  assert.equal(hasAiStudioPageAccess(null), false);
  assert.equal(hasAiStudioPageAccess(undefined), false);
});

test("hasAiStudioPageAccess: an admin without overrides bypasses the matrix", () => {
  assert.equal(bypassesPageAccess(admin), true);
  assert.equal(hasAiStudioPageAccess(admin), true);
});

test("hasAiStudioPageAccess: an admin with overrides is bound by the matrix", () => {
  assert.equal(bypassesPageAccess(adminWithOverrides), false);
  assert.equal(hasAiStudioPageAccess(adminWithOverrides), false);
});

test("hasAiStudioPageAccess: a plan user follows effectivePageAccess", () => {
  assert.equal(hasAiStudioPageAccess(planUser(true)), true);
  assert.equal(hasAiStudioPageAccess(planUser(false)), false);
});

test("hasAiStudioPageAccess: effectivePageAccess wins over the legacy flag", () => {
  // Revoked page, but the plan still advertises aiStudioAccess.
  assert.equal(hasAiStudioPageAccess(planUser(false, true)), false);
  // Granted page, but the plan flag is false.
  assert.equal(hasAiStudioPageAccess(planUser(true, false)), true);
});

test("hasAiStudioPageAccess: legacy payload falls back to aiStudioAccess", () => {
  const legacy = { role: "user", aiStudioAccess: true } as any;
  const legacyDenied = { role: "user", aiStudioAccess: false } as any;
  assert.equal(hasAiStudioPageAccess(legacy), true);
  assert.equal(hasAiStudioPageAccess(legacyDenied), false);
});
