/**
 * "Remember me" session lifetimes.
 *
 * The JWT expiry and the cookie maxAge are two separate numbers that must never
 * drift apart — a cookie outliving its token (or the reverse) produces a session
 * that looks valid in the browser but 401s on every request.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SESSION_COOKIE_MAX_AGE,
  sessionCookieMaxAgeMs,
  tokenLifetime,
} from './session-ttl';

const DAY = 24 * 60 * 60 * 1000;

test('checked "Remember me" lasts 30 days in both the token and the cookie', () => {
  assert.equal(tokenLifetime(true), '30d');
  assert.equal(sessionCookieMaxAgeMs(true), 30 * DAY);
});

test('unchecked "Remember me" lasts a single day', () => {
  assert.equal(tokenLifetime(false), '1d');
  assert.equal(sessionCookieMaxAgeMs(false), DAY);
});

test('flows that pass no choice keep the original 7-day session', () => {
  assert.equal(tokenLifetime(undefined), '7d');
  assert.equal(sessionCookieMaxAgeMs(undefined), 7 * DAY);
});

test('cookie maxAge always matches the units in the token lifetime', () => {
  for (const rememberMe of [true, false, undefined]) {
    const days = Number(tokenLifetime(rememberMe).replace('d', ''));
    assert.equal(sessionCookieMaxAgeMs(rememberMe), days * DAY);
  }
});

test('the shared table and the helper agree', () => {
  assert.equal(SESSION_COOKIE_MAX_AGE.remembered, 30 * DAY);
  assert.equal(SESSION_COOKIE_MAX_AGE.short, DAY);
  assert.equal(SESSION_COOKIE_MAX_AGE.standard, 7 * DAY);
});
