/**
 * Page Access Overrides resolution.
 *
 * Regression: overrides used to live only on the subscription, so an account
 * with no active subscription could not persist them at all — unchecked pages
 * reappeared on the next login. They now live on the user and always win.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  allPagesAllowed,
  computePageAccess,
  decideGatedPage,
  hasPageAccessOverrides,
  sanitizePageAccessOverrides,
  toPageAccessMap,
} from './page-access';

const plan = {
  pageAccess: { dashboard: true, pricing: true, channels: true, workflows: true },
  inboxAccess: true,
  newsletterAccess: false,
  aiStudioAccess: true,
};

test('plan matrix is the base when there are no overrides', () => {
  const { effectivePageAccess, hasOverrides } = computePageAccess({ plan });
  assert.equal(effectivePageAccess.dashboard, true);
  assert.equal(effectivePageAccess.workflows, true);
  assert.equal(effectivePageAccess.outbox, false);
  assert.equal(hasOverrides, false);
});

test('plan flags fill the synthetic keys', () => {
  const { effectivePageAccess } = computePageAccess({ plan });
  assert.equal(effectivePageAccess.inbox, true); // inboxAccess
  assert.equal(effectivePageAccess.newsletters, false); // newsletterAccess
  assert.equal(effectivePageAccess.aiStudio, true); // aiStudioAccess
  // Contacts inherits the inbox gate when it has no key of its own.
  assert.equal(effectivePageAccess.contacts, true);
});

test('a per-user false hides a page the plan allows', () => {
  const { effectivePageAccess, hasOverrides } = computePageAccess({
    plan,
    user: { pageAccessOverrides: { inbox: false, contacts: false, aiStudio: false, team: false } },
  });
  assert.equal(effectivePageAccess.inbox, false);
  assert.equal(effectivePageAccess.contacts, false);
  assert.equal(effectivePageAccess.aiStudio, false);
  assert.equal(effectivePageAccess.team, false);
  assert.equal(hasOverrides, true);
  // Untouched pages keep the plan value.
  assert.equal(effectivePageAccess.workflows, true);
});

test('a per-user true opens a page the plan denies', () => {
  const { effectivePageAccess } = computePageAccess({
    plan: { ...plan, pageAccess: { ...plan.pageAccess, outbox: false } },
    user: { pageAccessOverrides: { outbox: true } },
  });
  assert.equal(effectivePageAccess.outbox, true);
});

test('user overrides beat legacy subscription overrides', () => {
  const { effectivePageAccess } = computePageAccess({
    plan,
    subscription: { pageAccess: { inbox: true, outbox: true } },
    user: { pageAccessOverrides: { inbox: false } },
  });
  assert.equal(effectivePageAccess.inbox, false);
  assert.equal(effectivePageAccess.outbox, true);
});

test('override wins over an admin allowance that would force the page on', () => {
  const { effectivePageAccess } = computePageAccess({
    plan,
    user: { safetyMeterAllowed: true, labelManagementAllowed: true, pageAccessOverrides: { safetyMeter: false } },
  });
  assert.equal(effectivePageAccess.safetyMeter, false);
  // labelLogs was not overridden, so the allowance still widens it.
  assert.equal(effectivePageAccess.labelLogs, true);
});

test('no subscription falls back to a stored override map, not the plan', () => {
  const { effectivePageAccess } = computePageAccess({
    plan: null,
    subscription: null,
    fallback: { dashboard: true, pricing: true, inbox: false },
    user: { pageAccessOverrides: { inbox: true, team: false } },
  });
  assert.equal(effectivePageAccess.dashboard, true);
  assert.equal(effectivePageAccess.inbox, true);
  assert.equal(effectivePageAccess.team, false);
  // No plan → plan-gated keys default off unless overridden.
  assert.equal(effectivePageAccess.newsletters, false);
});

test('allPagesAllowed() marks every key true', () => {
  const all = allPagesAllowed();
  assert.ok(Object.keys(all).length >= 26);
  assert.ok(Object.values(all).every((value) => value === true));
});

test('toPageAccessMap coerces non-booleans and rejects junk', () => {
  assert.deepEqual(toPageAccessMap({ a: true, b: 'yes', c: 1 }), { a: true, b: false, c: false });
  assert.deepEqual(toPageAccessMap(null), {});
  assert.deepEqual(toPageAccessMap(['inbox']), {});
});

test('sanitizePageAccessOverrides drops unknown keys', () => {
  const clean = sanitizePageAccessOverrides({ inbox: false, notAPage: true });
  assert.deepEqual(clean, { inbox: false });
});

// ---------------------------------------------------------------------------
// API gate resolution (`decideGatedPage`) — the server-side twin of the sidebar
// ---------------------------------------------------------------------------

test('decideGatedPage: no plan and no override denies the page', () => {
  assert.equal(decideGatedPage({ role: 'user', hasOverrides: false, planFlag: false }), false);
  assert.equal(decideGatedPage({ role: 'user', planFlag: null }), false);
});

test('decideGatedPage: the plan flag decides when nothing else applies', () => {
  assert.equal(decideGatedPage({ role: 'user', planFlag: true }), true);
  assert.equal(decideGatedPage({ role: 'agent', planFlag: false }), false);
});

test('decideGatedPage: an explicit override wins in both directions', () => {
  assert.equal(decideGatedPage({ override: false, role: 'user', planFlag: true }), false);
  assert.equal(decideGatedPage({ override: true, role: 'user', planFlag: false }), true);
  // …even for an admin, which is what makes the drawer stick after re-login.
  assert.equal(decideGatedPage({ override: false, role: 'admin', planFlag: true }), false);
});

test('decideGatedPage: an admin without overrides bypasses the plan', () => {
  assert.equal(decideGatedPage({ role: 'admin', hasOverrides: false, planFlag: false }), true);
  // Once an admin has overrides the matrix applies again.
  assert.equal(decideGatedPage({ role: 'admin', hasOverrides: true, planFlag: false }), false);
});

test('hasPageAccessOverrides detects a non-empty override map only', () => {
  assert.equal(hasPageAccessOverrides({ pageAccessOverrides: { inbox: false } }), true);
  assert.equal(hasPageAccessOverrides({ pageAccessOverrides: {} }), false);
  assert.equal(hasPageAccessOverrides({ pageAccessOverrides: null }), false);
  assert.equal(hasPageAccessOverrides({ pageAccessOverrides: ['inbox'] }), false);
  assert.equal(hasPageAccessOverrides(null), false);
});
