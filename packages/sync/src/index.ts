/**
 * @contribution/sync — operation queue and sync state machine.
 *
 * Scope, stated honestly: a versioned SINGLE-WRITER operation log with
 * acknowledgement, replay, and idempotency. Not OT. Not a CRDT. Concurrent
 * multi-writer merge is not correct here and is surfaced as a conflict state
 * rather than silently resolved. See docs/OFFLINE-SYNC.md.
 *
 * This package depends only on core's operation types, which is what would let
 * a real CRDT slot in later without touching the editor.
 *
 * Milestone 1 ships contracts. Implementation lands in Milestone 6.
 */

import type {
  DraftId,
  LoggedOperation,
  OpId,
  SyncEvent,
  SyncState,
  SyncStatus,
} from '@contribution/core';

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

export interface PushRequest {
  readonly draftId: DraftId;
  readonly ops: readonly LoggedOperation[];
  /** Highest version the client believes the server has. */
  readonly baseVersion: number;
}

export type PushResponse =
  | { readonly kind: 'ack'; readonly ackedOpIds: readonly OpId[]; readonly serverVersion: number }
  | { readonly kind: 'conflict'; readonly serverVersion: number }
  | { readonly kind: 'error'; readonly retryable: boolean; readonly message: string };

export interface SyncTransport {
  push(request: PushRequest, signal: AbortSignal): Promise<PushResponse>;
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

/**
 * Order is preserved per draft. Operations are not commutative — SplitBlock
 * followed by InsertText into the new block cannot be reordered — so batches
 * are ordered and gap-free.
 *
 * Idempotency is by client-generated `opId`: the server dedupes, so replaying
 * an op that was delivered but whose ack was lost is a no-op. Without this, the
 * most common real-world failure (ack lost on a flaky connection) silently
 * duplicates the user's text.
 */
export interface SyncQueue {
  enqueue(op: LoggedOperation): void;
  peekBatch(maxOps: number): readonly LoggedOperation[];
  ack(opIds: readonly OpId[]): void;
  readonly depth: number;
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export interface SyncEngine {
  readonly status: SyncStatus;
  dispatch(event: SyncEvent): SyncState;
  subscribe(listener: (status: SyncStatus) => void): () => void;
  start(): void;
  stop(): void;
}

// ---------------------------------------------------------------------------
// Conflict handling
// ---------------------------------------------------------------------------

/**
 * Prototype policy: server wins, local document preserved in a backup snapshot,
 * conflict surfaced in the UI. Deliberately not an automatic merge — an
 * automatic merge here would be wrong in ways that are invisible until a user
 * loses work.
 */
export interface ConflictResolution {
  readonly strategy: 'server-wins-with-local-backup';
  readonly backupDraftId: DraftId;
  readonly serverVersion: number;
  readonly localVersion: number;
  readonly discardedOpCount: number;
}

// ---------------------------------------------------------------------------
// Failure Lab
// ---------------------------------------------------------------------------

export type NetworkMode = 'online' | 'high-latency' | 'intermittent' | 'offline';

/**
 * Drives the mock transport. Seeded, so a failure scenario is a repeatable
 * test rather than an anecdote.
 *
 * `dropAckRate` is the important one: it delivers the operation and throws away
 * the acknowledgement, forcing the replay path and proving deduplication
 * actually works. That bug is invisible unless you test for it deliberately.
 */
export interface NetworkProfile {
  readonly mode: NetworkMode;
  readonly latencyMs: number;
  readonly jitterMs: number;
  readonly failureRate: number;
  readonly dropAckRate: number;
  readonly seed: number;
}

export const ONLINE_PROFILE: NetworkProfile = {
  mode: 'online',
  latencyMs: 40,
  jitterMs: 10,
  failureRate: 0,
  dropAckRate: 0,
  seed: 1,
};
