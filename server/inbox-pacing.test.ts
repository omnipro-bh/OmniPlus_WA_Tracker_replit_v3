/**
 * Synthetic tests for per-channel Inbox pacing. No network or database calls.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  INBOX_PACING_DEFAULTS,
  InboxPacer,
  type InboxPacingMode,
} from "./inbox-pacing";

interface HarnessOptions {
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  manualSleep?: boolean;
}

function makeHarness(options: HarnessOptions = {}) {
  let now = 0;
  const sleeps: number[] = [];
  const modes: Array<{ channelId: number; mode: InboxPacingMode }> = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimer = 1;
  const pendingSleeps: Array<{ ms: number; resolve: () => void }> = [];

  const sleep =
    options.sleep ??
    (options.manualSleep
      ? (ms: number) =>
          new Promise<void>((resolve) => {
            sleeps.push(ms);
            pendingSleeps.push({ ms, resolve });
          })
      : async (ms: number) => {
          sleeps.push(ms);
          await Promise.resolve();
        });

  const pacer = new InboxPacer({
    now: options.now ?? (() => now),
    random: options.random ?? (() => 0.5),
    sleep,
    schedule: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    cancelSchedule: (handle) => {
      timers.delete(Number(handle));
    },
    onModeChange: (channelId, mode) => {
      modes.push({ channelId, mode });
    },
  });

  return {
    pacer,
    sleeps,
    modes,
    timers,
    pendingSleeps,
    setNow: (value: number) => {
      now = value;
    },
    advance: (delta: number) => {
      now += delta;
    },
    fireOnlyTimer: () => {
      const entry = [...timers.entries()][0];
      assert.ok(entry, "expected a recovery timer");
      const [id, timer] = entry;
      timers.delete(id);
      timer.fn();
      return timer.ms;
    },
  };
}

test("low volume sends go out immediately with no delay", async () => {
  const h = makeHarness();

  // Up to the threshold (3 sends in the window) stays in immediate mode.
  const results = await Promise.all([
    h.pacer.send(1, async () => "a"),
    h.pacer.send(1, async () => "b"),
    h.pacer.send(1, async () => "c"),
  ]);

  assert.deepEqual(results, ["a", "b", "c"]);
  assert.deepEqual(h.sleeps, []);
  assert.equal(h.pacer.isQueued(1), false);
  assert.deepEqual(h.modes, []);
});

test("spaced sends never trigger queued mode even after many messages", async () => {
  const h = makeHarness();

  for (let i = 0; i < 6; i++) {
    await h.pacer.send(7, async () => i);
    h.advance(INBOX_PACING_DEFAULTS.burstWindowMs + 1);
  }

  assert.deepEqual(h.sleeps, []);
  assert.equal(h.pacer.isQueued(7), false);
  assert.deepEqual(h.modes, []);
});

test("exceeding 3 sends in 5s queues the burst send with a random delay", async () => {
  const h = makeHarness({ random: () => 0.5 });

  await Promise.all([
    h.pacer.send(1, async () => 1),
    h.pacer.send(1, async () => 2),
    h.pacer.send(1, async () => 3),
  ]);
  assert.deepEqual(h.sleeps, []);

  // 4th send within 5s -> burst detected, this send waits 2s (0.5 of 1000..3000).
  const fourth = await h.pacer.send(1, async () => 4);
  assert.equal(fourth, 4);
  assert.deepEqual(h.sleeps, [2000]);
  assert.deepEqual(h.modes, [{ channelId: 1, mode: "queued" }]);
  assert.equal(h.pacer.isQueued(1), true);

  // Queue is empty now, but the burst window is still hot: remains queued and
  // arms recovery for the rest of the 5s window.
  assert.equal(h.timers.size, 1);
  assert.equal([...h.timers.values()][0].ms, 5000);
});

test("queued sends are serialized and each gets its own 1-3s delay", async () => {
  const randomValues = [0, 0.5, 1, 0.25];
  const h = makeHarness({ random: () => randomValues.shift() ?? 0.5 });

  // Prime the burst threshold (all immediate).
  await Promise.all([
    h.pacer.send(2, async () => "p1"),
    h.pacer.send(2, async () => "p2"),
    h.pacer.send(2, async () => "p3"),
  ]);

  let active = 0;
  let maxActive = 0;
  const order: number[] = [];
  const jobs = [1, 2, 3, 4].map((n) =>
    h.pacer.send(2, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(n);
      await Promise.resolve();
      active -= 1;
      return n;
    })
  );

  assert.deepEqual(await Promise.all(jobs), [1, 2, 3, 4]);
  assert.equal(maxActive, 1);
  assert.deepEqual(order, [1, 2, 3, 4]);
  assert.deepEqual(h.sleeps, [1000, 2000, 3000, 1500]);
});

test("pacing is per-channel: a burst on one channel does not delay another", async () => {
  const h = makeHarness({ manualSleep: true });

  await Promise.all([
    h.pacer.send(1, async () => 1),
    h.pacer.send(1, async () => 2),
    h.pacer.send(1, async () => 3),
  ]);

  // Channel 1 enters queued mode and its send is waiting on the delay.
  const channelOneSend = h.pacer.send(1, async () => "channel-1");
  assert.equal(h.sleeps.length, 1);
  assert.equal(h.pacer.isQueued(1), true);
  assert.equal(h.pacer.queueDepth(1), 0); // the one job is currently sleeping

  // Channel 2 still sends immediately while channel 1's delay is pending.
  const channelTwoResult = await h.pacer.send(2, async () => "channel-2");
  assert.equal(channelTwoResult, "channel-2");
  assert.equal(h.pacer.isQueued(2), false);
  assert.equal(h.sleeps.length, 1);

  h.pendingSleeps.shift()!.resolve();
  assert.equal(await channelOneSend, "channel-1");
});

test("returns to immediate mode when queue is empty and burst window is quiet", async () => {
  const h = makeHarness({ random: () => 0 });

  await Promise.all([
    h.pacer.send(3, async () => 1),
    h.pacer.send(3, async () => 2),
    h.pacer.send(3, async () => 3),
  ]);
  await h.pacer.send(3, async () => 4);
  assert.deepEqual(h.sleeps, [1000]);
  assert.equal(h.pacer.isQueued(3), true);

  // After the quiet window, the recovery timer flips the channel back.
  h.advance(INBOX_PACING_DEFAULTS.burstWindowMs);
  const timerMs = h.fireOnlyTimer();
  assert.equal(timerMs, INBOX_PACING_DEFAULTS.burstWindowMs);
  assert.equal(h.pacer.isQueued(3), false);
  assert.deepEqual(
    h.modes.filter((m) => m.channelId === 3),
    [
      { channelId: 3, mode: "queued" },
      { channelId: 3, mode: "immediate" },
    ]
  );

  // Next send is immediate again with no delay.
  const before = h.sleeps.length;
  assert.equal(await h.pacer.send(3, async () => "calm"), "calm");
  assert.equal(h.sleeps.length, before);
});

test("a failed queued send rejects its caller without stalling the queue", async () => {
  const h = makeHarness({ random: () => 0 });

  await Promise.all([
    h.pacer.send(4, async () => 1),
    h.pacer.send(4, async () => 2),
    h.pacer.send(4, async () => 3),
  ]);

  const failing = h.pacer.send(4, async () => {
    throw new Error("provider rejected");
  });
  const next = h.pacer.send(4, async () => "ok");

  await assert.rejects(failing, /provider rejected/);
  assert.equal(await next, "ok");
  assert.deepEqual(h.sleeps, [1000, 1000]);
});
