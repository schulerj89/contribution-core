/**
 * Draft lifecycle and sync state machines.
 *
 * Defined in `core` because the STATES and TRANSITIONS are part of the
 * cross-platform contract, while the transports that drive them are not. A
 * Kotlin client implements the same machine over WorkManager; the state names
 * and legal transitions must match (docs/CROSS-PLATFORM.md).
 */

import type { ClientId, CommunityId, DraftId, OpId } from './ids.js';

// ---------------------------------------------------------------------------
// Draft lifecycle
// ---------------------------------------------------------------------------

export type DraftLifecycleState =
  | 'draft'
  | 'dirty'
  | 'saving'
  | 'saved'
  | 'publishing'
  | 'published'
  | 'publishFailed';

export interface DraftMeta {
  readonly draftId: DraftId;
  readonly lifecycle: DraftLifecycleState;
  readonly updatedAt: number;
  readonly lastAckedSeq: number;
  readonly targetCommunityId: CommunityId | null;
}

// ---------------------------------------------------------------------------
// Sync state machine
// ---------------------------------------------------------------------------

/** See the diagram in docs/OFFLINE-SYNC.md. */
export type SyncState =
  | 'offline'
  | 'idle'
  | 'queued'
  | 'sending'
  | 'retrying'
  | 'conflict';

export type SyncEvent =
  | { readonly type: 'connectivity'; readonly online: boolean }
  | { readonly type: 'operationQueued' }
  | { readonly type: 'flush' }
  | { readonly type: 'ack'; readonly opIds: readonly OpId[]; readonly serverVersion: number }
  | { readonly type: 'transportError'; readonly retryable: boolean }
  | { readonly type: 'versionConflict'; readonly serverVersion: number }
  | { readonly type: 'conflictResolved' };

/** Every state and event kind, so the transition function can be tested
 *  exhaustively rather than on the pairs someone thought of. */
export const SYNC_STATES = [
  'offline',
  'idle',
  'queued',
  'sending',
  'retrying',
  'conflict',
] as const;

export interface SyncStatus {
  readonly state: SyncState;
  readonly queueDepth: number;
  readonly lastAckAt: number | null;
  readonly attempt: number;
  readonly nextRetryAt: number | null;
  readonly clientId: ClientId;
}

/**
 * Retry policy — exponential backoff with FULL jitter.
 *
 * Jitter is not cosmetic: without it every client that lost a shared backend
 * reconnects in the same instant. Part of the cross-platform contract so one
 * platform cannot stampede the backend on behalf of the others.
 */
export const RETRY_BASE_MS = 500;
export const RETRY_MAX_MS = 30_000;

/** delay = random(0, min(RETRY_MAX_MS, RETRY_BASE_MS * 2^attempt)) */
export type ComputeRetryDelay = (attempt: number, random: () => number) => number;

/**
 * Pure transition function. Total: every (state, event) pair maps to a state,
 * including illegal ones, which return the current state unchanged so a
 * malformed event cannot wedge the machine.
 */
export type SyncTransition = (state: SyncState, event: SyncEvent) => SyncState;

// ---------------------------------------------------------------------------
// Persistence flush bounds
// ---------------------------------------------------------------------------

/**
 * Ceilings on deferred persistence. The scheduler intentionally starves
 * low-priority work during sustained typing (docs/HOT-PATH.md); these bounds
 * are what stop starvation from becoming data loss. They make worst-case
 * unsaved work a statable quantity rather than "however long the user typed".
 */
export const PERSIST_FLUSH_INTERVAL_MS = 500;
export const PERSIST_FLUSH_MAX_OPS = 64;

/** Tail length beyond which the snapshot is rewritten to bound replay cost. */
export const SNAPSHOT_REWRITE_THRESHOLD_OPS = 200;
