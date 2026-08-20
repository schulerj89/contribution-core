/**
 * A minimal promise wrapper over IndexedDB.
 *
 * Hand-rolled rather than pulling in `idb`: the surface we need is four
 * operations, and this package's whole point is that a peer package can be
 * swapped for a native one (Core Data, Room). A thin wrapper keeps the
 * IndexedDB-specific part small and obvious.
 *
 * The subtlety this exists to hide: an IDB transaction auto-commits when the
 * event loop yields. `await`ing anything other than an IDB request inside a
 * transaction silently kills it, which surfaces as a mysterious
 * TransactionInactiveError. Every helper here keeps its awaits on requests
 * belonging to the transaction it was given.
 */

import { PersistenceError } from './schema.js';

export function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

export function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('transaction failed'));
    transaction.onabort = () => reject(transaction.error ?? new Error('transaction aborted'));
  });
}

export interface OpenOptions {
  readonly name: string;
  readonly version: number;
  readonly upgrade: (db: IDBDatabase, fromVersion: number) => void;
  readonly factory?: IDBFactory;
}

export async function openDatabase(options: OpenOptions): Promise<IDBDatabase> {
  const factory =
    options.factory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;

  if (!factory) {
    // Private browsing in some engines, or a non-browser host. The caller can
    // degrade to memory-only rather than crashing the editor.
    throw new PersistenceError(
      'STORAGE_UNAVAILABLE',
      'IndexedDB is not available in this environment',
    );
  }

  const request = factory.open(options.name, options.version);

  return new Promise((resolve, reject) => {
    request.onupgradeneeded = (event) => {
      options.upgrade(request.result, event.oldVersion);
    };
    request.onsuccess = () => {
      const db = request.result;
      // Another tab asked to upgrade. Close so it can proceed rather than
      // blocking it forever; the caller reopens.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () =>
      reject(
        new PersistenceError('STORAGE_UNAVAILABLE', `could not open database: ${String(request.error)}`),
      );
    request.onblocked = () =>
      reject(
        new PersistenceError(
          'STORAGE_UNAVAILABLE',
          'another tab is holding an older version of the database open',
        ),
      );
  });
}

/** Collect every record an index yields for a key range, in index order. */
export async function getAllFromIndex<T>(
  store: IDBObjectStore,
  indexName: string,
  range: IDBKeyRange,
): Promise<T[]> {
  return requestToPromise(store.index(indexName).getAll(range) as IDBRequest<T[]>);
}
