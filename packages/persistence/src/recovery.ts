/**
 * Snapshot + tail replay. Pure — no IndexedDB, no clock.
 *
 * This is the part of persistence with real logic, so it is separated from the
 * storage layer and tested directly. The storage layer is plumbing and is
 * covered by fake-indexeddb plus a real-browser refresh test.
 *
 * The load-bearing property: **replay uses the same `apply` as live editing.**
 * There is no second interpretation of an operation, so a recovered document
 * cannot drift from one that was never closed.
 */

import { apply, deserialize, serialize } from '@contribution/core';
import type { ContributionDocument, LoggedOperation } from '@contribution/core';
import { PersistenceError } from './schema.js';
import type { DraftRecord, OpLogRecord } from './schema.js';

export interface RecoveredDraft {
  readonly document: ContributionDocument;
  readonly meta: DraftRecord['meta'];
  /**
   * The snapshot BEFORE the tail was replayed.
   *
   * This is the only document in the recovery result that a sync baseline may
   * safely be set to. `document` already contains `tailOps`, so using it as a
   * baseline and then replaying the tail applies every operation twice.
   */
  readonly snapshotDocument: ContributionDocument;
  /**
   * The operations replayed on top of the snapshot, in order.
   *
   * All of them, not just the unacknowledged ones. Resending an operation the
   * server already has is free — that is what `opId` deduplication is for —
   * whereas failing to resend one the server never got loses it silently, and
   * `acked` is unreliable precisely when it matters (a crash between the write
   * and the acknowledgement).
   */
  readonly tailOps: readonly LoggedOperation[];
  /** Unacknowledged subset, for reporting. */
  readonly pendingOps: readonly LoggedOperation[];
  /** Recorded so recovery cost is observable rather than guessed at. */
  readonly replayedOpCount: number;
  readonly highestSeq: number;
}

/**
 * Rebuild a draft from its snapshot and the operations after it.
 *
 * `entries` may contain operations already baked into the snapshot; they are
 * skipped by sequence, not by trust.
 */
export function recoverDraft(
  record: DraftRecord,
  entries: readonly OpLogRecord[],
): RecoveredDraft {
  // Deserialize rather than trusting the stored object: IndexedDB round-trips
  // structured clones, and a record written by an older build (or a different
  // client) is untrusted input like any other.
  const snapshot = deserialize(serialize(record.document));

  const ordered = [...entries].sort((a, b) => a.seq - b.seq);
  const tail = ordered.filter((entry) => entry.seq > record.snapshotSeq);

  assertContiguous(tail, record);

  let document = snapshot;
  for (const entry of tail) {
    try {
      document = apply(document, entry.op).doc;
    } catch (cause) {
      // A log that will not replay is corrupt. Handing back the partially
      // replayed document would give the user a draft that silently lost the
      // rest of their edits.
      throw new PersistenceError(
        'REPLAY_FAILED',
        `operation at seq ${entry.seq} could not be applied: ${String(cause)}`,
        { draftId: record.draftId, seq: entry.seq, opId: entry.opId },
      );
    }
  }

  const highest = ordered.length > 0 ? (ordered[ordered.length - 1] as OpLogRecord).seq : record.snapshotSeq;

  return {
    document,
    snapshotDocument: snapshot,
    tailOps: tail.map(toLoggedOperation),
    meta: record.meta,
    // Pending is by `acked`, NOT by position relative to the snapshot. An
    // operation can be acknowledged and still live in the tail.
    pendingOps: ordered.filter((entry) => !entry.acked).map(toLoggedOperation),
    replayedOpCount: tail.length,
    highestSeq: highest,
  };
}

/**
 * The tail must be gap-free and must start exactly where the snapshot ends.
 *
 * A gap means a write was lost — a browser killed mid-flush, a quota error, a
 * partially cleared store. Replaying across it produces a document that looks
 * plausible and is missing edits, which then syncs. Refusing is the only safe
 * response.
 */
function assertContiguous(tail: readonly OpLogRecord[], record: DraftRecord): void {
  let expected = record.snapshotSeq + 1;
  for (const entry of tail) {
    if (entry.seq !== expected) {
      throw new PersistenceError(
        'OPLOG_GAP',
        `expected seq ${expected} but found ${entry.seq}; the operation log is missing entries`,
        { draftId: record.draftId, expected, found: entry.seq },
      );
    }
    expected += 1;
  }
}

function toLoggedOperation(entry: OpLogRecord): LoggedOperation {
  return {
    opId: entry.opId,
    clientId: entry.clientId,
    seq: entry.seq,
    baseVersion: entry.baseVersion,
    op: entry.op,
    createdAt: entry.createdAt,
  };
}

/**
 * Whether the snapshot should be rewritten.
 *
 * Rewriting is what keeps recovery cost bounded: without it the tail grows for
 * the life of the draft and reopening a long-edited document replays thousands
 * of operations.
 */
export function shouldRewriteSnapshot(
  snapshotSeq: number,
  highestSeq: number,
  thresholdOps: number,
): boolean {
  return highestSeq - snapshotSeq >= thresholdOps;
}
