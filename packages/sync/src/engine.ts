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
  /**
   * Called when sync halts on a version conflict, with the document the client
   * believes in, so the caller can preserve it before the server's version
   * wins. Sync itself keeps no backup — that is storage's job.
   */
  readonly onConflict?: (serverVersion: number) => void;
}

const DEFAULT_MAX_BATCH = 32;

export class SyncEngine {
  private readonly queue = new SyncQueue();
  private readonly options: SyncEngineOptions;
  private readonly listeners = new Set<(status: SyncStatus) => void>();

  private state: SyncState = 'idle';
  /** Depth of `batchNotify` nesting, and whether a notification is owed. */
  private notifyDepth = 0;
  private notifyPending = false;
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

  /**
   * Tell the engine what version the server is at.
   *
   * Needed after re-baselining on recovery: the server is seeded with the
   * recovered snapshot, whose version is not 0, and a client still claiming 0
   * would false-conflict on its first send.
   */
  setServerVersion(version: number): void {
    this.serverVersion = version;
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
      // Cancel any armed retry: it was scheduled against the old connectivity
      // state, and leaving it running means a stale callback fires later
      // against a machine that has moved on.
      this.cancelRetry?.();
      this.cancelRetry = null;
      this.attempt = 0;
      this.nextRetryAt = null;

      if (this.queue.depth > 0) {
        // `retrying` needs a `flush`, not an `operationQueued`.
        //
        // Reconnecting from `retrying` is a no-op transition (connectivity only
        // moves things OUT of `offline`), and `drain()` refuses to start while
        // `retrying` so as not to defeat backoff. Cancelling the timer without
        // this left sync deadlocked: no timer, no drain, queue never empties —
        // observed as "retrying · 7 queued" forever after clicking online.
        //
        // `retrying + flush -> sending` is the legal edge, and it is the right
        // meaning: reconnecting retries NOW instead of waiting out the backoff.
        this.dispatch(this.state === 'retrying' ? { type: 'flush' } : { type: 'operationQueued' });
      }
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
    // `retrying` means a backoff timer is armed; entering here would send
    // immediately and defeat it. `offline` and `conflict` are halts.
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

        // `flush` from `idle` is a no-op by design — the machine knows nothing
        // about queue depth — so the engine announces the queue first. Without
        // this, every batch after the first stayed in `idle`: a retryable error
        // never reached `retrying`, a permanent one never reached `conflict`,
        // and the backoff guard could not stop a keystroke re-entering the
        // transport.
        if (this.state === 'idle') this.dispatch({ type: 'operationQueued' });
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

          // Ack and re-announce as ONE observable step.
          //
          // `ack` returns the machine to `idle`, and if more work remains the
          // very next thing that happens is `operationQueued`. Notifying in
          // between publishes a status of `idle` with a non-empty queue — the
          // UI reads "synced" while operations are still owed. Real, and
          // measured at 15% of a reconnect window before this.
          this.batchNotify(() => {
            this.dispatch({
              type: 'ack',
              opIds: response.ackedOpIds,
              serverVersion: response.serverVersion,
            });
            if (this.queue.depth > 0) this.dispatch({ type: 'operationQueued' });
          });

          this.options.onAcked?.(response.ackedOpIds, response.serverVersion);
          continue;
        }

        if (response.kind === 'conflict') {
          this.serverVersion = response.serverVersion;
          this.dispatch({ type: 'versionConflict', serverVersion: response.serverVersion });
          this.options.onConflict?.(response.serverVersion);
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
      // Dispatch, never assign. An earlier version set `this.state = 'queued'`
      // directly to get drain() past its `retrying` guard, which meant the
      // state machine no longer described the engine's behaviour — the one
      // thing a pure transition function is for. `retrying + flush -> sending`
      // is a legal edge, and drain() re-announces the queue itself.
      this.dispatch({ type: 'flush' });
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

  /** Run `fn` publishing at most one status update, after it completes. */
  private batchNotify(fn: () => void): void {
    this.notifyDepth += 1;
    try {
      fn();
    } finally {
      this.notifyDepth -= 1;
      if (this.notifyDepth === 0 && this.notifyPending) {
        this.notifyPending = false;
        this.emit();
      }
    }
  }

  private notify(): void {
    if (this.notifyDepth > 0) {
      this.notifyPending = true;
      return;
    }
    this.emit();
  }

  private emit(): void {
    const status = this.status;
    for (const listener of this.listeners) listener(status);
  }
}
