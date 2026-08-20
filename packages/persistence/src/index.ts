/**
 * @contribution/persistence — IndexedDB drafts and operation log.
 *
 * Two-tier by design: a snapshot plus a tail log, so recovery cost is bounded
 * by unsaved edits rather than document history. See docs/OFFLINE-SYNC.md.
 *
 * Milestone 1 ships contracts. Implementation lands in Milestone 8.
 */

import type {
  ContributionDocument,
  DraftId,
  DraftMeta,
  LoggedOperation,
  MediaId,
  UploadId,
} from '@contribution/core';

export const DB_NAME = 'contribution-drafts';
export const DB_VERSION = 1;

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export interface DraftRecord {
  readonly draftId: DraftId;
  readonly document: ContributionDocument;
  readonly schemaVersion: number;
  readonly meta: DraftMeta;
  /** Log sequence this snapshot already includes. Replay starts after it. */
  readonly snapshotSeq: number;
}

export interface OpLogRecord extends LoggedOperation {
  readonly draftId: DraftId;
  readonly acked: boolean;
}

export interface MediaRecord {
  readonly uploadId: UploadId;
  readonly draftId: DraftId;
  readonly mediaId: MediaId;
  readonly fileMeta: { readonly name: string; readonly size: number; readonly mimeType: string };
  readonly chunkManifest: readonly { readonly index: number; readonly size: number; readonly hash: string }[];
  readonly uploadedChunks: readonly number[];
  readonly status: string;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface DraftStore {
  /** Snapshot + replay of the unacked tail. Uses the same `apply` as live
   *  editing, so recovery cannot drift from normal operation. */
  load(draftId: DraftId): Promise<RecoveredDraft | null>;

  /** Queues a write. Returns immediately; the actual IDB call is batched. */
  enqueue(draftId: DraftId, op: LoggedOperation): void;

  /** Forces a flush. Called on visibilitychange and beforeunload. */
  flush(): Promise<void>;

  writeSnapshot(record: DraftRecord): Promise<void>;
  markAcked(draftId: DraftId, upToSeq: number): Promise<void>;
  pruneAcked(draftId: DraftId): Promise<void>;

  putMedia(record: MediaRecord): Promise<void>;
  listMedia(draftId: DraftId): Promise<readonly MediaRecord[]>;

  list(): Promise<readonly DraftMeta[]>;
  delete(draftId: DraftId): Promise<void>;
}

export interface RecoveredDraft {
  readonly document: ContributionDocument;
  readonly meta: DraftMeta;
  /** Replayed but unacknowledged — goes straight back on the sync queue. */
  readonly pendingOps: readonly LoggedOperation[];
  readonly media: readonly MediaRecord[];
  /** Recorded so recovery cost is observable in the HUD, not guessed at. */
  readonly replayedOpCount: number;
  readonly recoveryDurationMs: number;
}

/**
 * Batching policy. Bounds live in core (PERSIST_FLUSH_INTERVAL_MS,
 * PERSIST_FLUSH_MAX_OPS) because worst-case data loss is a product decision,
 * not a storage-layer one.
 */
export interface FlushPolicy {
  readonly intervalMs: number;
  readonly maxOps: number;
  /** Scheduler that must resolve AFTER paint, never inside the input task. */
  schedule(task: () => void): void;
}
