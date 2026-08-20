/**
 * P1 — recovery fidelity: snapshot + replayed tail ≡ the document as edited live.
 * P2 — snapshot equivalence: rewriting the snapshot never changes the result.
 * P4 — a gap in the log is refused loudly, never silently skipped.
 *
 * P1 and P2 are property-based because the failure mode is silent: a recovery
 * that drops one operation produces a document that looks entirely plausible,
 * and the user then keeps editing it and syncs the result.
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import { apply, asClientId, asDraftId, asOpId, SCHEMA_VERSION } from '@contribution/core';
import type { ContributionDocument, LoggedOperation, Operation } from '@contribution/core';
import { arbDocument, arbOperationFor } from '@contribution/core/testing';
import { recoverDraft, shouldRewriteSnapshot } from './recovery.js';
import { PersistenceError } from './schema.js';
import type { DraftRecord, OpLogRecord } from './schema.js';

const DRAFT = asDraftId('draft-1');
const CLIENT = asClientId('client-1');

function meta(): DraftRecord['meta'] {
  return {
    draftId: DRAFT,
    lifecycle: 'dirty',
    updatedAt: 0,
    lastAckedSeq: 0,
    targetCommunityId: null,
  };
}

function record(document: ContributionDocument, snapshotSeq = 0): DraftRecord {
  return { draftId: DRAFT, document, schemaVersion: SCHEMA_VERSION, meta: meta(), snapshotSeq };
}

function entry(op: Operation, seq: number, acked = false): OpLogRecord {
  return {
    draftId: DRAFT,
    opId: asOpId(`op-${seq}`),
    clientId: CLIENT,
    seq,
    baseVersion: seq - 1,
    op,
    createdAt: seq * 10,
    acked,
  };
}

/** A document plus a valid operation sequence, each generated against the
 *  running document — the same shape a real session produces. */
const arbSession = arbDocument.chain((doc) =>
  fc.integer({ min: 1, max: 8 }).chain((count) => {
    const build = (
      current: ContributionDocument,
      remaining: number,
      acc: Operation[],
    ): fc.Arbitrary<{ initial: ContributionDocument; ops: Operation[] }> => {
      if (remaining === 0) return fc.constant({ initial: doc, ops: acc });
      return arbOperationFor(current).chain((op) =>
        build(apply(current, op).doc, remaining - 1, [...acc, op]),
      );
    };
    return build(doc, count, []);
  }),
);

const liveResult = (initial: ContributionDocument, ops: readonly Operation[]) =>
  ops.reduce((doc, op) => apply(doc, op).doc, initial);

describe('P1 — recovery fidelity', () => {
  it('reproduces the live document from a snapshot plus its tail', () => {
    fc.assert(
      fc.property(arbSession, ({ initial, ops }) => {
        const entries = ops.map((op, index) => entry(op, index + 1));
        const recovered = recoverDraft(record(initial, 0), entries);
        expect(recovered.document).toEqual(liveResult(initial, ops));
        expect(recovered.replayedOpCount).toBe(ops.length);
      }),
      { numRuns: 300 },
    );
  });

  it('is order-independent: entries arrive from IndexedDB unordered', () => {
    // IDB cursor order is index order, but a caller could pass anything.
    // Sorting by seq inside recovery makes that the caller's non-problem.
    fc.assert(
      fc.property(arbSession, ({ initial, ops }) => {
        const entries = ops.map((op, index) => entry(op, index + 1));
        const shuffled = [...entries].reverse();
        expect(recoverDraft(record(initial, 0), shuffled).document).toEqual(
          liveResult(initial, ops),
        );
      }),
      { numRuns: 150 },
    );
  });
});

describe('P2 — snapshot equivalence', () => {
  it('snapshotting at any point yields the same recovered document', () => {
    // Rewriting the snapshot is a background optimization. If it changed the
    // recovered document, drafts would drift depending on when a rewrite
    // happened to run — a bug that only appears in long sessions.
    fc.assert(
      fc.property(arbSession, ({ initial, ops }) => {
        const entries = ops.map((op, index) => entry(op, index + 1));
        const expected = liveResult(initial, ops);

        for (let cut = 0; cut <= ops.length; cut += 1) {
          const snapshotDoc = liveResult(initial, ops.slice(0, cut));
          // The tail still contains the already-snapshotted entries: recovery
          // must skip them by sequence rather than assume they were pruned.
          const recovered = recoverDraft(record(snapshotDoc, cut), entries);
          expect(recovered.document, `snapshot at ${cut}`).toEqual(expected);
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe('P4 — gaps are refused', () => {
  const doc = () => liveResult(fc.sample(arbDocument, 1)[0]!, []);

  it('throws when the log is missing an entry', () => {
    const base = doc();
    const op: Operation = { type: 'RemoveBlock', blockId: base.blocks[0]?.id ?? ('x' as never) };
    if (base.blocks.length === 0) return;

    const entries = [entry(op, 1), entry({ ...op }, 3)];
    expect(() => recoverDraft(record(base, 0), entries)).toThrowError(
      expect.objectContaining({ code: 'OPLOG_GAP' }),
    );
  });

  it('throws when the tail does not start where the snapshot ends', () => {
    const base = doc();
    if (base.blocks.length === 0) return;
    const op: Operation = { type: 'RemoveBlock', blockId: base.blocks[0]!.id };
    // Snapshot claims seq 5; the log jumps to 9.
    expect(() => recoverDraft(record(base, 5), [entry(op, 9)])).toThrowError(PersistenceError);
  });

  it('throws when an operation cannot be applied, rather than returning a partial document', () => {
    const base = doc();
    const bogus: Operation = {
      type: 'InsertText',
      blockId: 'nonexistent' as never,
      offset: 0,
      text: 'x',
    };
    expect(() => recoverDraft(record(base, 0), [entry(bogus, 1)])).toThrowError(
      expect.objectContaining({ code: 'REPLAY_FAILED' }),
    );
  });

  it('accepts an empty log', () => {
    const base = doc();
    const recovered = recoverDraft(record(base, 0), []);
    expect(recovered.document).toEqual(base);
    expect(recovered.replayedOpCount).toBe(0);
  });
});

describe('acked is independent of snapshotSeq', () => {
  it('returns unacked operations as pending even when the snapshot contains them', () => {
    // The two axes are orthogonal: `snapshotSeq` is a storage fact, `acked` is
    // a sync fact. Conflating them either replays an operation twice or drops
    // one from the sync queue.
    const base = fc.sample(arbDocument.filter((d) => d.blocks.length > 0), 1)[0]!;
    const op: Operation = { type: 'RemoveBlock', blockId: base.blocks[0]!.id };
    const entries = [entry(op, 1, false)];

    const snapshotAhead = recoverDraft(record(liveResult(base, [op]), 1), entries);
    expect(snapshotAhead.replayedOpCount, 'replayed an already-snapshotted op').toBe(0);
    expect(snapshotAhead.pendingOps, 'dropped an unacked op from the queue').toHaveLength(1);
  });

  it('omits acked operations from the pending queue', () => {
    const base = fc.sample(arbDocument.filter((d) => d.blocks.length > 0), 1)[0]!;
    const op: Operation = { type: 'RemoveBlock', blockId: base.blocks[0]!.id };
    const recovered = recoverDraft(record(base, 0), [entry(op, 1, true)]);
    expect(recovered.pendingOps).toHaveLength(0);
    expect(recovered.replayedOpCount).toBe(1);
  });

  it('reports the highest sequence seen, for the writer to continue from', () => {
    const base = fc.sample(arbDocument.filter((d) => d.blocks.length > 0), 1)[0]!;
    const op: Operation = { type: 'RemoveBlock', blockId: base.blocks[0]!.id };
    expect(recoverDraft(record(base, 0), [entry(op, 1)]).highestSeq).toBe(1);
    expect(recoverDraft(record(base, 7), []).highestSeq).toBe(7);
  });
});

describe('snapshot rewrite policy', () => {
  it('triggers once the tail reaches the threshold', () => {
    expect(shouldRewriteSnapshot(0, 199, 200)).toBe(false);
    expect(shouldRewriteSnapshot(0, 200, 200)).toBe(true);
    expect(shouldRewriteSnapshot(150, 350, 200)).toBe(true);
  });

  it('does not trigger on a fresh draft', () => {
    expect(shouldRewriteSnapshot(0, 0, 200)).toBe(false);
  });
});

describe('pending operations', () => {
  it('strips storage-only fields, returning a clean LoggedOperation', () => {
    const base = fc.sample(arbDocument.filter((d) => d.blocks.length > 0), 1)[0]!;
    const op: Operation = { type: 'RemoveBlock', blockId: base.blocks[0]!.id };
    const pending = recoverDraft(record(base, 0), [entry(op, 1)]).pendingOps[0] as LoggedOperation;

    expect(Object.keys(pending).sort()).toEqual(
      ['baseVersion', 'clientId', 'createdAt', 'op', 'opId', 'seq'].sort(),
    );
  });
});
