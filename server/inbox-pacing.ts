/**
 * Per-channel outbound pacing for the Inbox only.
 *
 * Workflow/chatbot sends deliberately do NOT run through this module — they
 * must be sent live immediately. Only the two Inbox agent-send routes
 * (`/api/chats/:contactPhone/send` and `.../send-template`) call `InboxPacer`.
 *
 * Modes for a channel:
 * - immediate (default): send with no delay.
 * - queued: entered when the number of outbound Inbox sends arriving inside the
 *   trailing `burstWindowMs` exceeds `burstThreshold` (default: more than 3 in
 *   5 seconds, so the 4th rapid send enters queued mode). While queued, sends
 *   run one at a time and each waits a random `minDelayMs`–`maxDelayMs`
 *   (default 1–3 seconds) before calling the provider.
 * - recovery: once the queue has drained and no new outbound send has arrived
 *   for `burstWindowMs`, the channel returns to immediate mode.
 */

export type InboxPacingMode = "immediate" | "queued";

export const INBOX_PACING_DEFAULTS = {
  burstThreshold: 3,
  burstWindowMs: 5_000,
  minDelayMs: 1_000,
  maxDelayMs: 3_000,
} as const;

export interface InboxPacerOptions {
  burstThreshold?: number;
  burstWindowMs?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancelSchedule?: (handle: unknown) => void;
  onModeChange?: (channelId: number, mode: InboxPacingMode) => void;
}

interface QueuedJob {
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

interface ChannelState {
  queued: boolean;
  recent: number[];
  queue: QueuedJob[];
  draining: boolean;
  quietHandle: unknown | null;
}

function defaultSchedule(fn: () => void, ms: number): unknown {
  const handle = setTimeout(fn, ms);
  // Never hold the process open just for a quiet-window check.
  (handle as { unref?: () => void }).unref?.();
  return handle;
}

function defaultCancelSchedule(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

export class InboxPacer {
  private readonly burstThreshold: number;
  private readonly burstWindowMs: number;
  private readonly minDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly cancelSchedule: (handle: unknown) => void;
  private readonly onModeChange?: (channelId: number, mode: InboxPacingMode) => void;
  private readonly states = new Map<number, ChannelState>();

  constructor(options: InboxPacerOptions = {}) {
    this.burstThreshold =
      options.burstThreshold ?? INBOX_PACING_DEFAULTS.burstThreshold;
    this.burstWindowMs =
      options.burstWindowMs ?? INBOX_PACING_DEFAULTS.burstWindowMs;
    this.minDelayMs = options.minDelayMs ?? INBOX_PACING_DEFAULTS.minDelayMs;
    this.maxDelayMs = options.maxDelayMs ?? INBOX_PACING_DEFAULTS.maxDelayMs;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.sleep =
      options.sleep ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.schedule = options.schedule ?? defaultSchedule;
    this.cancelSchedule =
      options.cancelSchedule ?? defaultCancelSchedule;
    this.onModeChange = options.onModeChange;
  }

  /**
   * Run one outbound Inbox send for `channelId`.
   *
   * Immediate mode calls `run` right away (no artificial delay). Queued mode
   * chains the send behind a random 1–3s delay and serializes it with the other
   * sends for the same channel. Rejections propagate to the caller and never
   * stall the rest of the queue.
   */
  send<T>(channelId: number, run: () => Promise<T>): Promise<T> {
    const now = this.now();
    const state = this.stateFor(channelId);
    this.pruneRecent(state, now);

    // Queue empty + quiet window elapsed => return to immediate mode even if
    // the recovery timer has not fired yet.
    if (
      state.queued &&
      state.queue.length === 0 &&
      !state.draining &&
      state.recent.length === 0
    ) {
      this.setMode(channelId, state, "immediate");
    }

    state.recent.push(now);

    if (!state.queued && state.recent.length > this.burstThreshold) {
      this.setMode(channelId, state, "queued");
    }

    if (!state.queued) {
      return run();
    }

    this.cancelQuietTimer(state);
    return new Promise<T>((resolve, reject) => {
      state.queue.push({
        run: run as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      void this.drain(channelId, state);
    });
  }

  /** Whether the channel is currently in queued (paced) mode. */
  isQueued(channelId: number): boolean {
    const state = this.states.get(channelId);
    if (!state) return false;
    const now = this.now();
    this.pruneRecent(state, now);
    if (
      state.queued &&
      state.queue.length === 0 &&
      !state.draining &&
      state.recent.length === 0
    ) {
      this.setMode(channelId, state, "immediate");
      this.states.delete(channelId);
    }
    return state.queued;
  }

  /** Sends currently waiting in the channel's queue (excluding one in flight). */
  queueDepth(channelId: number): number {
    return this.states.get(channelId)?.queue.length ?? 0;
  }

  private stateFor(channelId: number): ChannelState {
    let state = this.states.get(channelId);
    if (!state) {
      state = {
        queued: false,
        recent: [],
        queue: [],
        draining: false,
        quietHandle: null,
      };
      this.states.set(channelId, state);
    }
    return state;
  }

  private pruneRecent(state: ChannelState, now: number): void {
    const cutoff = now - this.burstWindowMs;
    while (state.recent.length > 0 && state.recent[0] <= cutoff) {
      state.recent.shift();
    }
  }

  private setMode(
    channelId: number,
    state: ChannelState,
    mode: InboxPacingMode
  ): void {
    const queued = mode === "queued";
    if (state.queued === queued) return;
    state.queued = queued;
    if (!queued) this.cancelQuietTimer(state);
    this.onModeChange?.(channelId, mode);
  }

  private nextDelay(): number {
    const r = Math.min(Math.max(this.random(), 0), 1);
    return Math.round(this.minDelayMs + r * (this.maxDelayMs - this.minDelayMs));
  }

  private async drain(channelId: number, state: ChannelState): Promise<void> {
    if (state.draining) return;
    state.draining = true;
    try {
      while (state.queue.length > 0) {
        const job = state.queue.shift()!;
        const delay = this.nextDelay();
        try {
          await this.sleep(delay);
          const value = await job.run();
          job.resolve(value);
        } catch (error) {
          job.reject(error);
        }
      }
    } finally {
      state.draining = false;
      if (state.queue.length > 0) {
        void this.drain(channelId, state);
      } else if (state.queued) {
        this.armQuietTimer(channelId, state);
      }
    }
  }

  private armQuietTimer(channelId: number, state: ChannelState): void {
    const now = this.now();
    this.pruneRecent(state, now);
    const last = state.recent[state.recent.length - 1];
    if (last === undefined) {
      this.setMode(channelId, state, "immediate");
      if (this.states.get(channelId) === state) this.states.delete(channelId);
      return;
    }

    const wait = Math.max(0, last + this.burstWindowMs - now);
    this.cancelQuietTimer(state);
    state.quietHandle = this.schedule(() => {
      state.quietHandle = null;
      if (state.queue.length > 0 || state.draining) return;
      const t = this.now();
      this.pruneRecent(state, t);
      if (state.queued && state.recent.length === 0) {
        this.setMode(channelId, state, "immediate");
        if (this.states.get(channelId) === state) this.states.delete(channelId);
      } else if (state.queued) {
        this.armQuietTimer(channelId, state);
      }
    }, wait);
  }

  private cancelQuietTimer(state: ChannelState): void {
    if (state.quietHandle != null) {
      this.cancelSchedule(state.quietHandle);
      state.quietHandle = null;
    }
  }
}

/**
 * Shared process-wide pacer for the Inbox routes. Workflow and bulk send paths
 * intentionally do not import this.
 */
export const inboxPacer = new InboxPacer({
  onModeChange: (channelId, mode) => {
    console.log(
      mode === "queued"
        ? `[InboxPacing] Channel ${channelId} entered queued mode (outbound burst detected)`
        : `[InboxPacing] Channel ${channelId} returned to immediate mode`
    );
  },
});
