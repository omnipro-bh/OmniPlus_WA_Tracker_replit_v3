/**
 * Reply routing tests: a workflow can be fed by several channels, so the reply
 * must leave on the channel that received the message. This is the regression
 * that made Channel B customers get answers from Channel A's number.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { isSendableChannel, pickSendChannel, type SendChannelLike } from './send-channel';

const channelA: SendChannelLike = {
  id: 1,
  status: 'ACTIVE',
  authStatus: 'AUTHORIZED',
  whapiChannelToken: 'token-a',
};

const channelB: SendChannelLike = {
  id: 2,
  status: 'ACTIVE',
  authStatus: 'AUTHORIZED',
  whapiChannelToken: 'token-b',
};

test('pickSendChannel replies on the channel that received the message', () => {
  // Both channels are ACTIVE/AUTHORIZED and A comes first: without the inbound
  // id this is exactly the bug (A replies to a B customer).
  const chosen = pickSendChannel([channelA, channelB], channelB.id);
  assert.equal(chosen?.id, channelB.id);
  assert.equal(chosen?.whapiChannelToken, 'token-b');
});

test('pickSendChannel is not order-dependent', () => {
  assert.equal(pickSendChannel([channelB, channelA], channelA.id)?.id, channelA.id);
  assert.equal(pickSendChannel([channelA, channelB], channelA.id)?.id, channelA.id);
});

test('pickSendChannel falls back to the first usable channel without an inbound id', () => {
  assert.equal(pickSendChannel([channelA, channelB], null)?.id, channelA.id);
  assert.equal(pickSendChannel([channelA, channelB], undefined)?.id, channelA.id);
});

test('pickSendChannel falls back when the inbound channel no longer has credentials', () => {
  const disconnectedB: SendChannelLike = { ...channelB, whapiChannelToken: null, waiaConnectionId: null };
  assert.equal(pickSendChannel([channelA, disconnectedB], disconnectedB.id)?.id, channelA.id);
});

test('pickSendChannel falls back when the inbound id is unknown to this tenant', () => {
  assert.equal(pickSendChannel([channelA, channelB], 9999)?.id, channelA.id);
});

test('pickSendChannel accepts a WAIA connection even without a WHAPI token', () => {
  const waiaB: SendChannelLike = { ...channelB, whapiChannelToken: null, waiaConnectionId: 'conn-b' };
  assert.equal(pickSendChannel([channelA, waiaB], waiaB.id)?.id, waiaB.id);
});

test('pickSendChannel skips channels that are not ACTIVE + AUTHORIZED on fallback', () => {
  const pending: SendChannelLike = { ...channelA, authStatus: 'PENDING' };
  assert.equal(pickSendChannel([pending], undefined), undefined);
  assert.equal(pickSendChannel([pending, channelB], undefined)?.id, channelB.id);
  // ...but an explicitly named inbound channel is still preferred, since it is
  // the number the customer actually messaged.
  assert.equal(pickSendChannel([pending], pending.id)?.id, pending.id);
});

test('pickSendChannel returns undefined when nothing can send', () => {
  assert.equal(pickSendChannel([], channelB.id), undefined);
  assert.equal(pickSendChannel([{ id: 3 }], 3), undefined);
});

test('isSendableChannel requires provider credentials', () => {
  assert.equal(isSendableChannel(channelA), true);
  assert.equal(isSendableChannel({ id: 4, waiaConnectionId: 'conn' }), true);
  assert.equal(isSendableChannel({ id: 5, whapiChannelToken: '' }), false);
  assert.equal(isSendableChannel(null), false);
  assert.equal(isSendableChannel(undefined), false);
});
