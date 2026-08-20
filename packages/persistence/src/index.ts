/**
 * @contribution/persistence — IndexedDB drafts and operation log.
 *
 * Two tiers: a snapshot plus a tail log, so recovery cost is bounded by unsaved
 * edits rather than by editing history. See docs/OFFLINE-SYNC.md.
 *
 * The layering that matters: the parts with real logic — replay and the flush
 * policy — are pure and unit-tested. The IndexedDB layer is plumbing, covered
 * by a spec-compliant fake for speed and by a real-browser refresh test for
 * truth. Unit-mocking IndexedDB by hand would mostly test the mock.
 *
 * Milestone 5 implements drafts. The sync queue that drains this log is
 * Milestone 6; `acked` already exists here because the two are one story.
 */

export * from './schema.js';
export * from './recovery.js';
export * from './batcher.js';
export * from './idb.js';
export * from './store.js';
