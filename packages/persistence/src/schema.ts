/**
 * The stored shape.
 *
 * Two tiers by design: a SNAPSHOT plus a TAIL LOG. Recovery replays only the
 * tail, so startup cost is bounded by unsaved edits rather than by the whole
 * editing history of the document (docs/OFFLINE-SYNC.md).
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

export const STORE_DRAFTS = 'drafts';
export const STORE_OPLOG = 'oplog';
export const STORE_MEDIA = 'media';

/** Index on oplog for "all entries of this draft, in sequence order". */
export const INDEX_OPLOG_BY_DRAFT = 'by-draft-seq';

export interface DraftRecord {
  readonly draftId: DraftId;
  readonly document: ContributionDocument;
  readonly schemaVersion: number;
  readonly meta: DraftMeta;
  /**
   * The log sequence this snapshot already contains.
   *
   * Recovery replays entries with `seq > snapshotSeq`. This is INDEPENDENT of
   * `acked`: an operation can be acknowledged by the server and still sit after
   * the snapshot, because acking is a sync concern and snapshotting is a
   * storage one. Conflating the two is an easy way to replay an operation
   * twice.
   */
  readonly snapshotSeq: number;
}

export interface OpLogRecord extends LoggedOperation {
  readonly draftId: DraftId;
  /** Server has it. Orthogonal to whether the snapshot contains it. */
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

export type PersistenceErrorCode =
  | 'OPLOG_GAP'
  | 'SNAPSHOT_AHEAD_OF_LOG'
  | 'UNSUPPORTED_DB_VERSION'
  | 'REPLAY_FAILED'
  | 'STORAGE_UNAVAILABLE';

/**
 * Recovery failures throw rather than returning a best-effort document.
 *
 * A partially-recovered draft is indistinguishable from a complete one to the
 * user, who then keeps editing it and syncs the result. Silent data loss is
 * worse than a visible failure — the same reasoning as core's refusal to clamp
 * an out-of-range operation.
 */
export class PersistenceError extends Error {
  readonly code: PersistenceErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: PersistenceErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(`[${code}] ${message}`);
    this.name = 'PersistenceError';
    this.code = code;
    this.details = details;
  }
}
