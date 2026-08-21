/**
 * An in-memory stand-in for the server.
 *
 * It genuinely applies operations and genuinely deduplicates by `opId`, because
 * the property we most need to test — a lost acknowledgement must not duplicate
 * the user's text — is only meaningful against a server that actually dedupes.
 * A mock that echoed "ok" would make the test pass and prove nothing.
 *
 * Not a claim about production behaviour. It validates CLIENT behaviour under
 * specified conditions (docs/TRADEOFFS.md §9).
 */

import { apply, createDocument } from '@contribution/core';
import type {
  ContributionDocument,
  DocumentId,
  LoggedOperation,
  OpId,
} from '@contribution/core';

export type ServerResponse =
  | { readonly kind: 'ack'; readonly ackedOpIds: readonly OpId[]; readonly serverVersion: number }
  | { readonly kind: 'conflict'; readonly serverVersion: number }
  | { readonly kind: 'error'; readonly retryable: boolean; readonly message: string };

/** Retention window for deduplication, in operations. */
const SEEN_CAPACITY = 50_000;

export class MockSyncServer {
  private document: ContributionDocument;
  /**
   * Every opId accepted, bounded.
   *
   * A real server would keep this in durable storage with a retention window.
   * Here it is capped so a long demo session does not grow an unbounded set in
   * the page — at the cost that an operation resent after more than
   * SEEN_CAPACITY others would be applied twice. Stated because it is a
   * property of the mock, not of the protocol.
   */
  private readonly seen = new Set<string>();
  private applied = 0;

  constructor(documentId: DocumentId) {
    this.document = createDocument(documentId);
  }

  /**
   * Accept a batch.
   *
   * Already-seen operations are acknowledged WITHOUT being reapplied. That is
   * the whole mechanism: the client cannot tell a first delivery from a resend,
   * so the server has to be the one that remembers.
   */
  receive(ops: readonly LoggedOperation[], baseVersion?: number): ServerResponse {
    // Version check. Previously `baseVersion` was accepted and ignored, so the
    // server could NEVER return a conflict — the `versionConflict` transition,
    // the engine's conflict branch, and the Resolve button were all unreachable
    // while OFFLINE-SYNC.md described them as built.
    //
    // `undefined` means the caller is not participating in version checking,
    // which keeps the deduplication tests independent of it.
    // A batch we have seen in its entirety is a pure replay — the client
    // resending after a lost acknowledgement. It must be acked WITHOUT a
    // version check: the client's `baseVersion` is necessarily stale (it never
    // heard the version that its own operations produced), so checking would
    // turn every recovered lost-ack into a false conflict.
    const allSeen = ops.length > 0 && ops.every((entry) => this.seen.has(entry.opId));

    if (!allSeen && baseVersion !== undefined && baseVersion !== this.document.version) {
      return { kind: 'conflict', serverVersion: this.document.version };
    }

    const ackedOpIds: OpId[] = [];

    for (const entry of ops) {
      if (this.seen.has(entry.opId)) {
        ackedOpIds.push(entry.opId);
        continue;
      }
      try {
        this.document = apply(this.document, entry.op).doc;
      } catch (cause) {
        // An operation the server cannot apply is a permanent failure, not a
        // transient one — retrying it forever would hide the problem.
        return { kind: 'error', retryable: false, message: `rejected ${entry.opId}: ${String(cause)}` };
      }
      this.seen.add(entry.opId);
      if (this.seen.size > SEEN_CAPACITY) {
        const oldest = this.seen.values().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
      this.applied += 1;
      ackedOpIds.push(entry.opId);
    }

    return { kind: 'ack', ackedOpIds, serverVersion: this.document.version };
  }

  /** Operations actually folded in, as opposed to acknowledged. The gap
   *  between this and ack count is exactly the deduplication. */
  get appliedCount(): number {
    return this.applied;
  }

  get version(): number {
    return this.document.version;
  }

  snapshot(): ContributionDocument {
    return this.document;
  }

  /**
   * Seed the server with the document the client is starting from.
   *
   * A REAL GAP made explicit. Operations address blocks by id, so a server that
   * has never seen the draft rejects the very first `InsertText` as unknown.
   * A production implementation would negotiate this — the first sync pushes a
   * snapshot, or the draft is created server-side and handed down — and that
   * handshake is not built here.
   *
   * Seeding keeps the offline/replay/idempotency behaviour honest to test while
   * leaving the missing piece named rather than papered over.
   * See docs/OFFLINE-SYNC.md, "What this is, and is not".
   */
  setBaseline(document: ContributionDocument): void {
    this.document = document;
  }

  /** Simulate another writer having advanced the server. */
  forceVersion(version: number): void {
    this.document = { ...this.document, version };
  }
}
