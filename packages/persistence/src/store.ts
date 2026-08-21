/**
 * The IndexedDB draft store.
 *
 * Everything here runs OFF the hot path. `enqueue` is the only method the
 * editor calls per operation, and it does nothing but hand the operation to
 * the batcher — no transaction, no serialization, no await.
 */

import { SNAPSHOT_REWRITE_THRESHOLD_OPS, serialize } from '@contribution/core';
import type {
  ContributionDocument,
  DraftId,
  DraftMeta,
  LoggedOperation,
} from '@contribution/core';

import { WriteBatcher } from './batcher.js';
import type { FlushReason } from './batcher.js';
import { getAllFromIndex, openDatabase, requestToPromise, transactionDone } from './idb.js';
import { recoverDraft, shouldRewriteSnapshot } from './recovery.js';
import type { RecoveredDraft } from './recovery.js';
import {
  DB_NAME,
  DB_VERSION,
  INDEX_OPLOG_BY_DRAFT,
  PersistenceError,
  STORE_DRAFTS,
  STORE_MEDIA,
  STORE_OPLOG,
} from './schema.js';
import type { DraftRecord, MediaRecord, OpLogRecord } from './schema.js';

export interface DraftStoreOptions {
  readonly draftId: DraftId;
  readonly now: () => number;
  readonly scheduleAfterPaint: (callback: () => void) => void;
  readonly factory?: IDBFactory;
  readonly snapshotThresholdOps?: number;
  /** Surfaced rather than thrown: a failed background write must not take the
   *  editor down, but it must not be silent either. */
  readonly onError?: (error: unknown) => void;
}

export class IndexedDbDraftStore {
  private readonly draftId: DraftId;
  private readonly batcher: WriteBatcher;
  private readonly snapshotThreshold: number;
  private readonly onError: (error: unknown) => void;
  private readonly options: DraftStoreOptions;

  private db: IDBDatabase | null = null;
  private seq = 0;
  private snapshotSeq = 0;
  /** Highest sequence the server has confirmed. Pruning must never pass it. */
  private lastAckedSeq = 0;
  private hasSnapshot = false;
  private loaded = false;
  private readonly preloadBuffer: LoggedOperation[] = [];
  private latestDocument: ContributionDocument | null = null;
  private latestMeta: DraftMeta | null = null;
  private writing: Promise<void> = Promise.resolve();
  private inFlightCount = 0;

  constructor(options: DraftStoreOptions) {
    this.options = options;
    this.draftId = options.draftId;
    this.snapshotThreshold = options.snapshotThresholdOps ?? SNAPSHOT_REWRITE_THRESHOLD_OPS;
    this.onError = options.onError ?? ((error) => console.error('[persistence]', error));

    this.batcher = new WriteBatcher({
      now: options.now,
      scheduleAfterPaint: options.scheduleAfterPaint,
      flush: (batch, reason) => this.writeBatch(batch, reason),
    });
  }

  /**
   * Open the database AND recover the draft, in one call.
   *
   * Deliberately not two methods. An open-but-not-yet-loaded store cannot
   * assign sequence numbers, so it silently buffers — a state that is easy to
   * leave a caller sitting in and impossible to notice, because everything
   * looks like it is working right up until nothing was saved. Returning the
   * recovered draft from `open()` removes the state rather than documenting it.
   *
   * Returns null for a draft that has never been saved.
   */
  async open(): Promise<RecoveredDraft | null> {
    this.db = await openDatabase({
      name: DB_NAME,
      version: DB_VERSION,
      ...(this.options.factory ? { factory: this.options.factory } : {}),
      upgrade: (db) => {
        if (!db.objectStoreNames.contains(STORE_DRAFTS)) {
          db.createObjectStore(STORE_DRAFTS, { keyPath: 'draftId' });
        }
        if (!db.objectStoreNames.contains(STORE_OPLOG)) {
          // Composite key so entries are unique per draft AND naturally
          // ordered by sequence, which is exactly the order replay needs.
          const oplog = db.createObjectStore(STORE_OPLOG, { keyPath: ['draftId', 'seq'] });
          oplog.createIndex(INDEX_OPLOG_BY_DRAFT, ['draftId', 'seq']);
        }
        if (!db.objectStoreNames.contains(STORE_MEDIA)) {
          db.createObjectStore(STORE_MEDIA, { keyPath: 'uploadId' });
        }
      },
    });
    return this.load();
  }

  /** Snapshot plus replayed tail. */
  private async load(): Promise<RecoveredDraft | null> {
    const db = this.require();
    const transaction = db.transaction([STORE_DRAFTS, STORE_OPLOG], 'readonly');

    const record = await requestToPromise<DraftRecord | undefined>(
      transaction.objectStore(STORE_DRAFTS).get(this.draftId) as IDBRequest<DraftRecord | undefined>,
    );
    if (!record) {
      // A draft that has never been saved is still "loaded" — we now know the
      // log is empty and can number from 1.
      this.loaded = true;
      this.drainPreloadBuffer();
      return null;
    }

    const entries = await getAllFromIndex<OpLogRecord>(
      transaction.objectStore(STORE_OPLOG),
      INDEX_OPLOG_BY_DRAFT,
      IDBKeyRange.bound([this.draftId, -Infinity], [this.draftId, Infinity]),
    );

    const recovered = recoverDraft(record, entries);
    this.seq = recovered.highestSeq;
    this.snapshotSeq = record.snapshotSeq;
    this.lastAckedSeq = record.meta.lastAckedSeq;
    this.hasSnapshot = true;
    this.latestDocument = recovered.document;
    this.latestMeta = recovered.meta;
    this.loaded = true;
    this.drainPreloadBuffer();
    return recovered;
  }

  /**
   * Record an applied operation. Called once per edit, from the post-paint
   * scheduler.
   *
   * Synchronous and I/O-free by construction: it assigns a sequence number and
   * pushes onto an in-memory array. The hot-path guard test asserts no
   * IndexedDB call happens before paint, and this is the method that would
   * break it.
   */
  enqueue(op: LoggedOperation, document: ContributionDocument, meta: DraftMeta): void {
    this.latestDocument = document;
    this.latestMeta = meta;

    // Until `load()` has run we do not know where the existing log ends, so we
    // cannot assign a sequence number. Numbering from 0 would collide with
    // stored entries — the oplog key is [draftId, seq] — and silently OVERWRITE
    // the user's recovered work.
    //
    // Buffering rather than dropping, because the editor is interactive from
    // the first frame by design: recovery is async precisely so a database read
    // never sits between the user and their cursor, which means edits before it
    // completes are expected, not exceptional.
    if (!this.loaded) {
      this.preloadBuffer.push(op);
      return;
    }

    this.seq += 1;
    this.batcher.enqueue({ ...op, seq: this.seq });
  }

  /** Assign sequence numbers to anything typed before recovery finished. */
  private drainPreloadBuffer(): void {
    const buffered = this.preloadBuffer.splice(0, this.preloadBuffer.length);
    for (const op of buffered) {
      this.seq += 1;
      this.batcher.enqueue({ ...op, seq: this.seq });
    }
  }

  /** Force a write. For `visibilitychange` and `beforeunload`. */
  flush(reason: FlushReason = 'explicit'): void {
    this.batcher.flush(reason);
  }

  /**
   * Operations accepted but not yet DURABLE — exactly what a crash would lose.
   *
   * Counts both the batcher's queue and writes already handed to IndexedDB but
   * not yet committed. Reporting only the queue would flip the UI to "saved"
   * the instant a flush was dispatched, which is a claim about intent rather
   * than about durability.
   */
  get unsavedCount(): number {
    return this.batcher.unsavedCount + this.inFlightCount;
  }

  /** Resolves once every queued write has landed. Tests and teardown. */
  async settled(): Promise<void> {
    await this.writing;
  }

  /**
   * Record that the server has these operations.
   *
   * Also advances `lastAckedSeq`, which is the CEILING on pruning: an entry
   * that has not been acknowledged is the only remaining record that the server
   * still needs it, so deleting it loses the operation permanently.
   */
  async markAckedUpTo(upToSeq: number): Promise<void> {
    if (upToSeq > this.lastAckedSeq) this.lastAckedSeq = upToSeq;
    await this.markAcked(upToSeq);
  }

  /** Mark specific operations acknowledged, by id. */
  async markAckedIds(opIds: readonly string[]): Promise<void> {
    if (opIds.length === 0) return;
    const db = this.require();
    const wanted = new Set(opIds);
    const transaction = db.transaction(STORE_OPLOG, 'readwrite');
    const store = transaction.objectStore(STORE_OPLOG);
    const entries = await getAllFromIndex<OpLogRecord>(
      store,
      INDEX_OPLOG_BY_DRAFT,
      IDBKeyRange.bound([this.draftId, -Infinity], [this.draftId, Infinity]),
    );
    let highest = this.lastAckedSeq;
    for (const record of entries) {
      if (!wanted.has(record.opId)) continue;
      if (!record.acked) store.put({ ...record, acked: true });
      if (record.seq > highest) highest = record.seq;
    }
    // Only advance the ceiling across a CONTIGUOUS acked prefix. A gap means an
    // earlier operation is still owed, and pruning past it would delete it.
    const ackedSeqs = new Set(
      entries.filter((r) => r.acked || wanted.has(r.opId)).map((r) => r.seq),
    );
    let contiguous = this.lastAckedSeq;
    while (ackedSeqs.has(contiguous + 1)) contiguous += 1;
    this.lastAckedSeq = contiguous;
    void highest;
    await transactionDone(transaction);
  }

  async markAcked(upToSeq: number): Promise<void> {
    const db = this.require();
    const transaction = db.transaction(STORE_OPLOG, 'readwrite');
    const store = transaction.objectStore(STORE_OPLOG);
    const entries = await getAllFromIndex<OpLogRecord>(
      store,
      INDEX_OPLOG_BY_DRAFT,
      IDBKeyRange.bound([this.draftId, -Infinity], [this.draftId, upToSeq]),
    );
    for (const record of entries) {
      if (!record.acked) store.put({ ...record, acked: true });
    }
    await transactionDone(transaction);
  }

  async putMedia(record: MediaRecord): Promise<void> {
    const db = this.require();
    const transaction = db.transaction(STORE_MEDIA, 'readwrite');
    transaction.objectStore(STORE_MEDIA).put(record);
    await transactionDone(transaction);
  }

  async listMedia(): Promise<readonly MediaRecord[]> {
    const db = this.require();
    const transaction = db.transaction(STORE_MEDIA, 'readonly');
    const all = await requestToPromise<MediaRecord[]>(
      transaction.objectStore(STORE_MEDIA).getAll() as IDBRequest<MediaRecord[]>,
    );
    return all.filter((record) => record.draftId === this.draftId);
  }

  async delete(): Promise<void> {
    const db = this.require();
    const transaction = db.transaction([STORE_DRAFTS, STORE_OPLOG], 'readwrite');
    transaction.objectStore(STORE_DRAFTS).delete(this.draftId);
    const oplog = transaction.objectStore(STORE_OPLOG);
    oplog.delete(IDBKeyRange.bound([this.draftId, -Infinity], [this.draftId, Infinity]));
    await transactionDone(transaction);
    this.seq = 0;
    this.snapshotSeq = 0;
    this.hasSnapshot = false;
    this.loaded = true;
  }

  close(): void {
    this.batcher.flush('explicit');
    this.db?.close();
    this.db = null;
  }

  // -------------------------------------------------------------------------

  /**
   * Writes are chained rather than run concurrently.
   *
   * Two overlapping flushes could interleave their transactions and commit a
   * snapshot that is older than the log entries it claims to contain, which
   * recovery would then reject as a gap. Serializing is cheap here because
   * flushes are at most a few per second.
   */
  private writeBatch(batch: readonly LoggedOperation[], _reason: FlushReason): void {
    this.inFlightCount += batch.length;
    // Captured SYNCHRONOUSLY, at the moment the batch is formed.
    //
    // `persistBatch` runs later, off a promise chain, and the user keeps
    // typing in the meantime — so by then `latestDocument` may be ahead of
    // this batch. Reading it inside `persistBatch` pairs a newer document with
    // an older sequence number, which is precisely the inconsistency that made
    // recovery replay operations the snapshot already contained.
    //
    // Because the batcher swaps out the WHOLE queue, the last operation in
    // `batch` is the most recently enqueued one, so this document is exactly
    // "ops 1..highestSeq applied". That pairing is what makes it safe to
    // advance `snapshotSeq` to `highestSeq` below.
    const document = this.latestDocument;
    const meta = this.latestMeta;

    this.writing = this.writing
      .then(() => this.persistBatch(batch, document, meta))
      .catch((error: unknown) => this.onError(error))
      .finally(() => {
        this.inFlightCount -= batch.length;
      });
  }

  private async persistBatch(
    batch: readonly LoggedOperation[],
    document: ContributionDocument | null,
    meta: DraftMeta | null,
  ): Promise<void> {
    const db = this.db;
    if (!db || batch.length === 0) return;

    const highestSeq = (batch[batch.length - 1] as LoggedOperation).seq;

    // Write the document when there is no snapshot yet, or when the tail has
    // grown enough to make recovery expensive. NOT on every flush: serializing
    // a 50K-character document every 500ms is the cost the two-tier design
    // exists to avoid.
    const writeSnapshot =
      document !== null &&
      meta !== null &&
      (!this.hasSnapshot || shouldRewriteSnapshot(this.snapshotSeq, highestSeq, this.snapshotThreshold));

    const transaction = db.transaction([STORE_OPLOG, STORE_DRAFTS], 'readwrite');
    const oplog = transaction.objectStore(STORE_OPLOG);

    for (const op of batch) {
      oplog.put({ ...op, draftId: this.draftId, acked: false } satisfies OpLogRecord);
    }

    if (writeSnapshot && document && meta) {
      const record: DraftRecord = {
        draftId: this.draftId,
        document: serialize(document) as ContributionDocument,
        schemaVersion: document.schemaVersion,
        meta,
        // Safe only because `document` was captured with this batch: the two
        // describe the same instant.
        snapshotSeq: highestSeq,
      };
      transaction.objectStore(STORE_DRAFTS).put(record);
    }

    await transactionDone(transaction);

    if (writeSnapshot) {
      const previousSnapshot = this.snapshotSeq;
      this.snapshotSeq = highestSeq;
      this.hasSnapshot = true;

      // Prune only what is BOTH folded into a previous snapshot AND confirmed
      // by the server.
      //
      // Pruning by snapshot alone deleted unacknowledged operations, which are
      // unrecoverable: the log is the only record that the server still needs
      // them. Measured before this fix — 6 of 12 unacked operations destroyed
      // by one rewrite, with a locally-correct document and a permanently
      // short replica.
      const pruneTo = Math.min(previousSnapshot, this.lastAckedSeq);
      if (pruneTo > 0) await this.pruneUpTo(pruneTo);
    }
  }

  /** Drop log entries the snapshot now contains, bounding recovery cost. */
  private async pruneUpTo(seq: number): Promise<void> {
    const db = this.db;
    if (!db) return;
    const transaction = db.transaction(STORE_OPLOG, 'readwrite');
    transaction
      .objectStore(STORE_OPLOG)
      .delete(IDBKeyRange.bound([this.draftId, -Infinity], [this.draftId, seq]));
    await transactionDone(transaction);
  }

  private require(): IDBDatabase {
    if (!this.db) {
      throw new PersistenceError('STORAGE_UNAVAILABLE', 'store is not open; call open() first');
    }
    return this.db;
  }
}
