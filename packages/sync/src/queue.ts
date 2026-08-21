/**
 * The outbound operation queue.
 *
 * Ordered and gap-free per draft, because operations are NOT commutative:
 * `SplitBlock` followed by `InsertText` into the new block cannot be reordered
 * without producing a different document. A batch is therefore always a PREFIX
 * of the queue, never an arbitrary subset.
 *
 * The whole durability mechanism is one rule: **an operation stays queued until
 * it is acknowledged.** A lost acknowledgement means the operation is simply
 * still there and gets resent; the server's `opId` deduplication makes that
 * harmless. There is no separate retry buffer, no dead-letter list, and no
 * "sent" state to keep in sync with reality.
 *
 * An earlier version tracked in-flight operations separately so a retry would
 * resend "the same batch". That was redundant: since nothing is removed until
 * acked, the next `take()` returns the same prefix anyway. Mutation testing
 * caught it — deleting the tracking changed no test outcome — and it is gone
 * rather than kept because it looked careful.
 */

import type { LoggedOperation, OpId } from '@contribution/core';

export class SyncQueue {
  private items: LoggedOperation[] = [];

  enqueue(op: LoggedOperation): void {
    this.items.push(op);
  }

  enqueueAll(ops: readonly LoggedOperation[]): void {
    for (const op of ops) this.items.push(op);
  }

  /**
   * The next batch: the first `maxOps` operations, in order.
   *
   * Non-destructive. Calling it twice without an intervening ack returns the
   * same operations, which is exactly what a retry needs.
   */
  take(maxOps: number): readonly LoggedOperation[] {
    return this.items.slice(0, Math.max(0, maxOps));
  }

  /**
   * Confirm delivery.
   *
   * Idempotent: acking an id twice, or acking one that was never sent, is a
   * no-op rather than an error. Both happen naturally when a retry and a
   * delayed acknowledgement cross on the wire.
   */
  ack(opIds: readonly OpId[]): number {
    if (opIds.length === 0) return 0;
    const acked = new Set<string>(opIds);
    const before = this.items.length;
    this.items = this.items.filter((op) => !acked.has(op.opId));
    return before - this.items.length;
  }

  get depth(): number {
    return this.items.length;
  }

  /** Everything still owed to the server. Surfaced for the UI and for tests. */
  pending(): readonly LoggedOperation[] {
    return this.items;
  }

  clear(): void {
    this.items = [];
  }
}
