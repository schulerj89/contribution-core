/**
 * @contribution/sync — the offline operation queue and its state machine.
 *
 * Scope, stated plainly: a versioned SINGLE-WRITER operation log with
 * acknowledgement, replay, and idempotency. Not OT. Not a CRDT. Concurrent
 * multi-writer merge is not correct here and is surfaced as a conflict state
 * rather than silently resolved (docs/OFFLINE-SYNC.md).
 *
 * The protocol — states, transitions, retry policy — lives in `core` because it
 * is a cross-platform contract. Everything here is the plumbing that drives it,
 * and is expected to be reimplemented natively on iOS and Android.
 *
 * This package depends only on core's operation types, which is what would let
 * a real CRDT slot in later without touching the editor.
 */

export * from './queue.js';
export * from './mock-server.js';
export * from './transport.js';
export * from './engine.js';
