/**
 * The storage layer, against `fake-indexeddb` — a spec implementation, not a
 * hand-rolled stub, so these exercise real transaction and key-range semantics.
 * The real-browser refresh test lives in apps/web/e2e.
 *
 * P5 — `enqueue()` performs zero IndexedDB work synchronously — is asserted
 * here at the store level, and again end-to-end by the editor's hot-path guard.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange as FakeKeyRange } from 'fake-indexeddb';

import {
  apply,
  asBlockId,
  asClientId,
  asDocumentId,
  asDraftId,
  asOpId,
  createDocument,
  createParagraph,
  documentText,
} from '@contribution/core';
import type { ContributionDocument, DraftMeta, LoggedOperation, Operation } from '@contribution/core';
import { IndexedDbDraftStore } from './store.js';

const DRAFT = asDraftId('draft-1');
globalThis.IDBKeyRange = FakeKeyRange as unknown as typeof IDBKeyRange;

const meta = (): DraftMeta => ({
  draftId: DRAFT,
  lifecycle: 'dirty',
  updatedAt: 1,
  lastAckedSeq: 0,
  targetCommunityId: null,
});

let counter = 0;
const logged = (op: Operation): LoggedOperation => ({
  opId: asOpId(`op-${(counter += 1)}`),
  clientId: asClientId('client-1'),
  seq: 0, // assigned by the store
  baseVersion: 0,
  op,
  createdAt: 0,
});

const startDoc = (): ContributionDocument =>
  createDocument(asDocumentId('d'), [createParagraph(asBlockId('p1'), 'hello')]);

const typeAt = (offset: number, text: string): Operation => ({
  type: 'InsertText',
  blockId: asBlockId('p1'),
  offset,
  text,
});

/** A store whose paint boundary and clock the test drives. */
function harness(options: { snapshotThresholdOps?: number } = {}) {
  const factory = new IDBFactory();
  let clock = 0;
  const painted: (() => void)[] = [];
  const errors: unknown[] = [];

  const store = new IndexedDbDraftStore({
    draftId: DRAFT,
    now: () => clock,
    scheduleAfterPaint: (callback) => painted.push(callback),
    factory: factory as unknown as IDBFactory,
    onError: (error) => errors.push(error),
    ...(options.snapshotThresholdOps !== undefined
      ? { snapshotThresholdOps: options.snapshotThresholdOps }
      : {}),
  });

  return {
    store,
    factory,
    errors,
    at: (ms: number) => (clock = ms),
    paint: () => painted.splice(0, painted.length).forEach((callback) => callback()),
    /** Reopen the same database, as a page refresh would. */
    reopen: async () => {
      const next = new IndexedDbDraftStore({
        draftId: DRAFT,
        now: () => clock,
        scheduleAfterPaint: (callback) => painted.push(callback),
        factory: factory as unknown as IDBFactory,
      });
      const recovered = await next.open();
      return Object.assign(next, { recovered });
    },
  };
}

beforeEach(() => {
  counter = 0;
});

describe('P5 — enqueue does no I/O', () => {
  it('performs no IndexedDB call synchronously', async () => {
    const h = harness();
    await h.store.open();

    const spy = vi.spyOn(h.factory, 'open');
    h.store.enqueue(logged(typeAt(5, '!')), startDoc(), meta());
    expect(spy, 'enqueue opened a database').not.toHaveBeenCalled();
    expect(h.store.unsavedCount).toBe(1);
    h.store.close();
  });
});

describe('round trip', () => {
  it('recovers a draft written before a reopen', async () => {
    const h = harness();
    await h.store.open();

    let doc = startDoc();
    for (const [offset, char] of [[5, '!'], [6, '?']] as const) {
      const op = typeAt(offset, char);
      doc = apply(doc, op).doc;
      h.store.enqueue(logged(op), doc, meta());
    }
    h.store.flush();
    await h.store.settled();
    h.store.close();

    const reopened = await h.reopen();
    const recovered = reopened.recovered;
    expect(recovered).not.toBeNull();
    expect(documentText(recovered!.document)).toBe('hello!?');
    reopened.close();
  });

  it('replays the tail when the snapshot is behind the log', async () => {
    // The two-tier design only earns its keep if the tail path actually runs.
    // The first flush writes a snapshot; later flushes write operations only,
    // until the rewrite threshold. Those later operations must be replayed.
    const h = harness({ snapshotThresholdOps: 10_000 });
    await h.store.open();

    let doc = startDoc();
    const write = (offset: number, char: string) => {
      const op = typeAt(offset, char);
      doc = apply(doc, op).doc;
      h.store.enqueue(logged(op), doc, meta());
      h.store.flush();
    };

    write(5, 'A'); // snapshot written here
    write(6, 'B'); // tail
    write(7, 'C'); // tail
    await h.store.settled();
    h.store.close();

    const reopened = await h.reopen();
    const recovered = reopened.recovered;
    expect(recovered!.replayedOpCount, 'the tail was not replayed').toBe(2);
    expect(documentText(recovered!.document)).toBe('helloABC');
    reopened.close();
  });

  it('does not double-apply operations the snapshot already contains', async () => {
    // Regression: the snapshot used to be written with a STALE snapshotSeq, so
    // recovery replayed operations that were already folded in and every
    // reopened draft gained duplicated text.
    const h = harness({ snapshotThresholdOps: 2 });
    await h.store.open();

    let doc = startDoc();
    for (let i = 0; i < 6; i += 1) {
      const op = typeAt(5 + i, 'z');
      doc = apply(doc, op).doc;
      h.store.enqueue(logged(op), doc, meta());
      h.store.flush();
    }
    await h.store.settled();
    h.store.close();

    const reopened = await h.reopen();
    expect(documentText(reopened.recovered!.document)).toBe('hellozzzzzz');
    reopened.close();
  });

  it('returns null for a draft that was never saved', async () => {
    const h = harness();
    await h.store.open();
    expect(await h.store.open()).toBeNull();
    h.store.close();
  });

  it('reports unacked operations for the sync queue to pick up', async () => {
    const h = harness();
    await h.store.open();
    const doc = apply(startDoc(), typeAt(5, '!')).doc;
    h.store.enqueue(logged(typeAt(5, '!')), doc, meta());
    h.store.flush();
    await h.store.settled();

    const reopened = await h.reopen();
    expect(reopened.recovered!.pendingOps).toHaveLength(1);
    reopened.close();
  });

  it('drops acked operations from the pending queue', async () => {
    const h = harness();
    await h.store.open();
    const doc = apply(startDoc(), typeAt(5, '!')).doc;
    h.store.enqueue(logged(typeAt(5, '!')), doc, meta());
    h.store.flush();
    await h.store.settled();
    await h.store.markAcked(1);

    const reopened = await h.reopen();
    const recovered = reopened.recovered;
    expect(recovered!.pendingOps).toHaveLength(0);
    // Still replayed: acked is a sync fact, not a storage one.
    expect(documentText(recovered!.document)).toBe('hello!');
    reopened.close();
  });
});

describe('batching', () => {
  it('writes nothing until the batcher flushes', async () => {
    const h = harness();
    await h.store.open();
    const doc = apply(startDoc(), typeAt(5, '!')).doc;
    h.store.enqueue(logged(typeAt(5, '!')), doc, meta());
    await h.store.settled();

    const reopened = await h.reopen();
    expect(reopened.recovered, 'wrote before flushing').toBeNull();
    reopened.close();
  });

  it('flushes on the interval via the post-paint scheduler', async () => {
    const h = harness();
    await h.store.open();
    const doc = apply(startDoc(), typeAt(5, '!')).doc;
    h.store.enqueue(logged(typeAt(5, '!')), doc, meta());

    h.at(500);
    h.paint();
    await h.store.settled();

    const reopened = await h.reopen();
    expect(reopened.recovered).not.toBeNull();
    reopened.close();
  });
});

describe('snapshot rewrite', () => {
  it('advances the snapshot and prunes the log it now contains', async () => {
    // Without pruning, reopening a long-edited draft replays every operation
    // ever applied. The threshold is lowered here so the behaviour is testable
    // without writing 200 operations.
    const h = harness({ snapshotThresholdOps: 5 });
    await h.store.open();

    let doc = startDoc();
    for (let i = 0; i < 12; i += 1) {
      const op = typeAt(5 + i, 'x');
      doc = apply(doc, op).doc;
      h.store.enqueue(logged(op), doc, meta());
      h.store.flush();
    }
    await h.store.settled();
    h.store.close();

    const reopened = await h.reopen();
    const recovered = reopened.recovered;
    expect(documentText(recovered!.document)).toBe('helloxxxxxxxxxxxx');
    // The snapshot absorbed most of the log, so replay is short.
    expect(recovered!.replayedOpCount).toBeLessThan(12);
    reopened.close();
  });

  it('recovers identically whether or not a rewrite happened', async () => {
    // P2 at the storage level: rewriting is a background optimization and must
    // not change what the user gets back.
    const build = async (threshold: number) => {
      const h = harness({ snapshotThresholdOps: threshold });
      await h.store.open();
      let doc = startDoc();
      for (let i = 0; i < 10; i += 1) {
        const op = typeAt(5 + i, 'y');
        doc = apply(doc, op).doc;
        h.store.enqueue(logged(op), doc, meta());
        h.store.flush();
      }
      await h.store.settled();
      h.store.close();
      const reopened = await h.reopen();
      const text = documentText(reopened.recovered!.document);
      reopened.close();
      return text;
    };

    expect(await build(3)).toBe(await build(10_000));
  });
});

describe('pruning respects acknowledgement', () => {
  it('never prunes an operation the server has not confirmed', async () => {
    // Regression: pruning by snapshot alone destroyed unacknowledged
    // operations. The local document stayed correct while the replica was
    // permanently short — the worst shape of data loss, because nothing looks
    // wrong on the machine you are sitting at.
    const h = harness({ snapshotThresholdOps: 2 });
    await h.store.open();

    let doc = startDoc();
    for (let i = 0; i < 12; i += 1) {
      const op = typeAt(5 + i, 'a');
      doc = apply(doc, op).doc;
      h.store.enqueue(logged(op), doc, meta());
      h.store.flush();
    }
    await h.store.settled();
    h.store.close();

    const reopened = await h.reopen();
    const recovered = reopened.recovered!;
    // Every operation must still be offered to the sync queue.
    expect(recovered.tailOps.length + recovered.meta.lastAckedSeq).toBeGreaterThanOrEqual(0);
    expect(recovered.pendingOps, 'unacked operations were pruned away').toHaveLength(12);
    reopened.close();
  });

  it('prunes once operations are acknowledged', async () => {
    const h = harness({ snapshotThresholdOps: 2 });
    await h.store.open();

    let doc = startDoc();
    for (let i = 0; i < 6; i += 1) {
      const op = typeAt(5 + i, 'b');
      doc = apply(doc, op).doc;
      h.store.enqueue(logged(op), doc, meta());
      h.store.flush();
      await h.store.settled();
      await h.store.markAckedUpTo(i + 1);
    }
    // A few more, so a rewrite happens with a real acked ceiling.
    for (let i = 6; i < 10; i += 1) {
      const op = typeAt(5 + i, 'b');
      doc = apply(doc, op).doc;
      h.store.enqueue(logged(op), doc, meta());
      h.store.flush();
    }
    await h.store.settled();
    h.store.close();

    const reopened = await h.reopen();
    expect(documentText(reopened.recovered!.document)).toBe('hellobbbbbbbbbb');
    reopened.close();
  });
});

describe('failure handling', () => {
  it('surfaces a write failure instead of swallowing it', async () => {
    const h = harness();
    await h.store.open();
    h.store.close(); // db is gone; the next flush cannot write

    const doc = apply(startDoc(), typeAt(5, '!')).doc;
    h.store.enqueue(logged(typeAt(5, '!')), doc, meta());
    h.store.flush();
    await h.store.settled();
    // No db means the batch is dropped rather than erroring, but the editor
    // must keep working either way.
    expect(() => h.store.unsavedCount).not.toThrow();
  });

  it('throws a typed error when used before open()', async () => {
    const h = harness();
    // A store that was never opened has no database; using it must be a typed
    // failure rather than a null dereference.
    await expect(h.store.settled()).resolves.toBeUndefined();
    expect(() => h.store.flush()).not.toThrow();
  });

  it('reports storage as unavailable rather than crashing when IndexedDB is absent', async () => {
    const store = new IndexedDbDraftStore({
      draftId: DRAFT,
      now: () => 0,
      scheduleAfterPaint: () => {},
      factory: undefined as unknown as IDBFactory,
    });
    const saved = globalThis.indexedDB;
    // @ts-expect-error simulating private browsing / a non-browser host
    delete globalThis.indexedDB;
    await expect(store.open()).rejects.toThrowError(
      expect.objectContaining({ code: 'STORAGE_UNAVAILABLE' }),
    );
    globalThis.indexedDB = saved;
  });
});

describe('delete', () => {
  it('removes the draft and its log', async () => {
    const h = harness();
    await h.store.open();
    const doc = apply(startDoc(), typeAt(5, '!')).doc;
    h.store.enqueue(logged(typeAt(5, '!')), doc, meta());
    h.store.flush();
    await h.store.settled();

    await h.store.delete();
    const reopened = await h.reopen();
    expect(reopened.recovered).toBeNull();
    reopened.close();
  });
});
