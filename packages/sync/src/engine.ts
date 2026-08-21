/**
 * The sync engine: queue + state machine + transport.
 *
 * The engine owns everything the machine deliberately does not — queue depth,
 * retry attempt counts, timers — and dispatches events into the pure
 * transition function in `core`. That split is what lets the protocol be a
 * cross-platform contract while the plumbing stays native.
 *
 * Nothing here runs on the hot path. `enqueue` is called from the post-paint
 * scheduler and does no I/O of its own.
 */

import { computeRetryDelay, syncTransition } from '@contribution/core';
import type { ClientId, LoggedOperation, SyncEvent, SyncState, SyncStatus } from '@contribution/core';

import { SyncQueue } from './queue.js';
import type { SyncTransport } from './transport.js';

export interface SyncEngineOptions {
  readonly transport: SyncTransport;
  readonly clientId: ClientId;
  readonly now: () => number;
  /** Injected so tests need no real timers. Returns a cancel function. */
  readonly schedule: (delayMs: number, callback: () => void) => () => void;
  readonly random?: () => number;
  readonly maxBatchOps?: number;
  /** Called when operations are durably acknowledged, so persistence can mark
   *  them acked and prune. */
  readonly onAcked?: (opIds: readonly string[], serverVersion: number) => void;
  readonly onError?: (error: unknown) => void;
}

const DEFAULT_MAX_BATCH = 32;

export class SyncEngine {
  private readonly queue = new SyncQueue();
  private readonly options: SyncEngineOptions;
  private readonly listeners = new Set<(status: SyncStatus) => void>();

  private state: SyncState = 'idle';
  private attempt = 0;
  private lastAckAt: number | null = null;
  private nextRetryAt: number | null = null;
  private cancelRetry: (() => void) | null = null;
  private running = false;
  private draining = false;
  private serverVersion = 0;

  constructor(options: SyncEngineOptions) {
    this.options = options;
  }

  // -------------------------------------------------------------------------

  get status(): SyncStatus {
    return {
      state: this.state,
      queueDepth: this.queue.depth,
      lastAckAt: this.lastAckAt,
      attempt: this.attempt,
      nextRetryAt: this.nextRetryAt,
      clientId: this.options.clientId,
    };
  }

  subscribe(listener: (status: SyncStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    this.running = true;
    void this.drain();
  }

  stop(): void {
    this.running = false;
    this.cancelRetry?.();
    this.cancelRetry = null;
  }

  /** Operations still owed to the server — what an offline session accumulates. */
  pending(): readonly LoggedOperation[] {
    return this.queue.pending();
  }

  /** Called post-paint. Appends and pokes the machine; performs no I/O. */
  enqueue(op: LoggedOperation): void {
    this.queue.enqueue(op);
    this.dispatch({ type: 'operationQueued' });
    void this.drain();
  }

  /** Restore operations recovered from IndexedDB. They were durable but never
   *  acknowledged, so they are owed to the server exactly like fresh ones. */
  restore(ops: readonly LoggedOperation[]): void {
    if (ops.length === 0) return;
    this.queue.enqueueAll(ops);
    this.dispatch({ type: 'operationQueued' });
    void this.drain();
  }

  setOnline(online: boolean): void {
    this.dispatch({ type: 'connectivity', online });
    if (online) {
      this.attempt = 0;
      this.nextRetryAt = null;
      // Coming back online: anything queued is owed again. The machine landed
      // in `idle`, so tell it there is work.
      if (this.queue.depth > 0) this.dispatch({ type: 'operationQueued' });
      void this.drain();
    } else {
      this.cancelRetry?.();
      this.cancelRetry = null;
      // Nothing to unwind: operations are only removed from the queue when the
      // server acknowledges them, so an unresolved batch is still queued.
    }
  }

  resolveConflict(): void {
    this.dispatch({ type: 'conflictResolved' });
    void this.drain();
  }

  // -------------------------------------------------------------------------

  /**
   * Send one batch, then loop while there is more.
   *
   * Guarded against re-entry: `enqueue` pokes the drain on every operation, and
   * without the guard a burst of typing would start a send per keystroke.
   */
  private async drain(): Promise<void> {
    if (this.draining || !this.running) return;
    if (this.state === 'offline' || this.state === 'conflict' || this.state === 'retrying') return;
    if (this.queue.depth === 0) return;

    this.draining = true;
    try {
      // `canSend()` rather than an inline comparison: TypeScript narrows
      // `this.state` from the guard above and does not know `dispatch` mutates
      // it mid-loop, so the inline form is a compile error on a check that is
      // genuinely necessary.
      while (this.running && this.queue.depth > 0 && this.canSend()) {
        const batch = this.queue.take(this.options.maxBatchOps ?? DEFAULT_MAX_BATCH);
        if (batch.length === 0) break;

        this.dispatch({ type: 'flush' });
        const response = await this.options.transport.push({
          ops: batch,
          baseVersion: this.serverVersion,
        });

        if (response.kind === 'ack') {
          this.queue.ack(response.ackedOpIds);
          this.serverVersion = response.serverVersion;
          this.lastAckAt = this.options.now();
          this.attempt = 0;
          this.nextRetryAt = null;
          this.dispatch({ type: 'ack', opIds: response.ackedOpIds, serverVersion: response.serverVersion });
          this.options.onAcked?.(response.ackedOpIds, response.serverVersion);
          continue;
        }

        if (response.kind === 'conflict') {
          this.serverVersion = response.serverVersion;
          this.dispatch({ type: 'versionConflict', serverVersion: response.serverVersion });
          break;
        }

        this.dispatch({ type: 'transportError', retryable: response.retryable });
        if (!response.retryable) {
          this.options.onError?.(new Error(response.message));
          break;
        }
        this.scheduleRetry();
        break;
      }
    } catch (error) {
      // A transport that throws rather than returning an error result must not
      // take the engine down; sync retries, the editor keeps working.
      this.options.onError?.(error);
      this.dispatch({ type: 'transportError', retryable: true });
      this.scheduleRetry();
    } finally {
      this.draining = false;
    }
  }

  private canSend(): boolean {
    return this.state !== 'offline' && this.state !== 'conflict';
  }

  private scheduleRetry(): void {
    // The batch stays in-flight so the SAME operations are resent. Sending
    // newer ones first would break ordering, and dropping them would lose work.
    this.attempt += 1;
    const delay = computeRetryDelay(this.attempt, this.options.random ?? Math.random);
    this.nextRetryAt = this.options.now() + delay;

    this.cancelRetry?.();
    this.cancelRetry = this.options.schedule(delay, () => {
      this.cancelRetry = null;
      if (!this.running || this.state === 'offline') return;
      this.dispatch({ type: 'flush' });
      // `flush` moved us to `sending`; drain() refuses to start from there, so
      // step back to `queued` and let the normal path run.
      this.state = 'queued';
      void this.drain();
    });
  }

  private dispatch(event: SyncEvent): SyncState {
    const next = syncTransition(this.state, event);
    if (next !== this.state) {
      this.state = next;
      this.notify();
    } else if (event.type === 'ack' || event.type === 'operationQueued') {
      // Queue depth changed even though the state did not; the UI still needs
      // to know.
      this.notify();
    }
    return next;
  }

  private notify(): void {
    const status = this.status;
    for (const listener of this.listeners) listener(status);
  }
}
