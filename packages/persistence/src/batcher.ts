/**
 * The write batching policy. Pure — no IndexedDB, no timers of its own.
 *
 * This is where "how much work can the user lose" is decided, so it is a
 * product decision expressed as code rather than an implementation detail. The
 * bounds live in `core` (PERSIST_FLUSH_INTERVAL_MS, PERSIST_FLUSH_MAX_OPS)
 * because worst-case data loss is not a storage-layer choice.
 *
 * The scheduler starves low-priority work during sustained typing
 * (docs/HOT-PATH.md). These ceilings are what stop starvation becoming data
 * loss: they make the worst case a statable quantity — "at most 500ms or 64
 * operations" — instead of "however long they typed without pausing".
 */

import { PERSIST_FLUSH_INTERVAL_MS, PERSIST_FLUSH_MAX_OPS } from '@contribution/core';
import type { LoggedOperation } from '@contribution/core';

export type FlushReason = 'max-ops' | 'interval' | 'explicit' | 'visibility-change';

export interface BatcherOptions {
  readonly maxOps?: number;
  readonly intervalMs?: number;
  /** Injected: no clock of our own, so the boundaries are directly testable. */
  readonly now: () => number;
  /** Runs a callback after the next paint. Never inside the input task. */
  readonly scheduleAfterPaint: (callback: () => void) => void;
  readonly flush: (batch: readonly LoggedOperation[], reason: FlushReason) => void;
}

export class WriteBatcher {
  private readonly maxOps: number;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly scheduleAfterPaint: (callback: () => void) => void;
  private readonly doFlush: BatcherOptions['flush'];

  private queue: LoggedOperation[] = [];
  private oldestQueuedAt: number | null = null;
  private scheduled = false;

  constructor(options: BatcherOptions) {
    this.maxOps = options.maxOps ?? PERSIST_FLUSH_MAX_OPS;
    this.intervalMs = options.intervalMs ?? PERSIST_FLUSH_INTERVAL_MS;
    this.now = options.now;
    this.scheduleAfterPaint = options.scheduleAfterPaint;
    this.doFlush = options.flush;
  }

  /**
   * Called from the post-paint scheduler, never from the input task.
   *
   * Does no I/O: it appends to an in-memory array and, at most once per frame,
   * asks to be woken after the next paint.
   */
  enqueue(op: LoggedOperation): void {
    if (this.queue.length === 0) this.oldestQueuedAt = this.now();
    this.queue.push(op);

    if (this.queue.length >= this.maxOps) {
      // Hard ceiling: flush immediately rather than waiting for a quiet frame.
      // Under sustained typing the scheduler may not give us one.
      this.flush('max-ops');
      return;
    }

    if (this.scheduled) return;
    this.scheduled = true;
    this.scheduleAfterPaint(this.onIdle);
  }

  /**
   * Post-paint tick. Flushes only once the interval has elapsed, so a burst of
   * typing produces one write rather than one per frame.
   */
  private onIdle = (): void => {
    this.scheduled = false;
    if (this.queue.length === 0) return;

    const waited = this.now() - (this.oldestQueuedAt ?? this.now());
    if (waited >= this.intervalMs) {
      this.flush('interval');
      return;
    }

    // Not yet due — come back next frame. This is the starvation-resistant
    // part: we keep asking rather than relying on a timer that a busy main
    // thread may deliver late.
    this.scheduled = true;
    this.scheduleAfterPaint(this.onIdle);
  };

  /** For `visibilitychange` and `beforeunload`, where there is no next frame. */
  flush(reason: FlushReason = 'explicit'): void {
    if (this.queue.length === 0) return;
    const batch = this.queue;
    // Swap before flushing: a flush that itself enqueues must land in the next
    // batch, not extend this one.
    this.queue = [];
    this.oldestQueuedAt = null;
    this.doFlush(batch, reason);
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  /**
   * Operations accepted but not yet written. This is exactly the work a crash
   * would lose, so it is exposed rather than internal — the HUD shows it.
   */
  get unsavedCount(): number {
    return this.queue.length;
  }
}
