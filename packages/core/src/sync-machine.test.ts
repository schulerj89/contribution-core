/**
 * P4 — the transition function is TOTAL and cannot be wedged.
 * P5 — backoff is full-jitter and bounded.
 *
 * Tested exhaustively over the cross product of states and events rather than
 * on hand-picked pairs, because the dangerous case is the one nobody thought
 * of: a late ack arriving after going offline, a conflict during a retry. A
 * wedged sync silently stops backing up the user's work, which looks exactly
 * like working software.
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import {
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  SYNC_STATES,
  asOpId,
  computeRetryDelay,
  isStalled,
  retryCeiling,
  syncTransition,
} from './index.js';
import type { SyncEvent, SyncState } from './index.js';

/** One representative of every event shape, including both boolean variants. */
const EVENTS: SyncEvent[] = [
  { type: 'connectivity', online: true },
  { type: 'connectivity', online: false },
  { type: 'operationQueued' },
  { type: 'flush' },
  { type: 'ack', opIds: [asOpId('a')], serverVersion: 1 },
  { type: 'transportError', retryable: true },
  { type: 'transportError', retryable: false },
  { type: 'versionConflict', serverVersion: 2 },
  { type: 'conflictResolved' },
];

describe('P4 — totality', () => {
  it('maps every state × event pair to a valid state', () => {
    for (const state of SYNC_STATES) {
      for (const event of EVENTS) {
        const next = syncTransition(state, event);
        expect(SYNC_STATES, `${state} + ${event.type} → ${next}`).toContain(next);
      }
    }
  });

  it('never throws, whatever it is handed', () => {
    for (const state of SYNC_STATES) {
      for (const event of EVENTS) {
        expect(() => syncTransition(state, event)).not.toThrow();
      }
    }
  });

  it('cannot be wedged by an arbitrary event sequence', () => {
    // The property that matters: from any state, some finite sequence of legal
    // events reaches `idle` again. A machine with a black hole would back up
    // nothing and report nothing.
    fc.assert(
      fc.property(
        fc.constantFrom(...SYNC_STATES),
        fc.array(fc.constantFrom(...EVENTS), { maxLength: 30 }),
        (start, events) => {
          const reached = events.reduce(syncTransition, start as SyncState);

          const recovery: SyncEvent[] = [
            { type: 'connectivity', online: false },
            { type: 'connectivity', online: true },
            { type: 'conflictResolved' },
          ];
          expect(recovery.reduce(syncTransition, reached)).toBe('idle');
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('connectivity outranks everything', () => {
  it('goes offline from any state when the network drops', () => {
    for (const state of SYNC_STATES) {
      expect(syncTransition(state, { type: 'connectivity', online: false })).toBe('offline');
    }
  });

  it('returns to idle from offline, and leaves other states alone', () => {
    expect(syncTransition('offline', { type: 'connectivity', online: true })).toBe('idle');
    // Regaining a connection we never lost must not interrupt an in-flight send.
    expect(syncTransition('sending', { type: 'connectivity', online: true })).toBe('sending');
    expect(syncTransition('conflict', { type: 'connectivity', online: true })).toBe('conflict');
  });

  it('keeps queueing edits made while offline', () => {
    // The whole point of offline-first: the editor keeps working and the
    // machine simply stays offline rather than rejecting the operation.
    expect(syncTransition('offline', { type: 'operationQueued' })).toBe('offline');
  });
});

describe('the happy path', () => {
  it('idle → queued → sending → idle', () => {
    let state: SyncState = 'idle';
    state = syncTransition(state, { type: 'operationQueued' });
    expect(state).toBe('queued');
    state = syncTransition(state, { type: 'flush' });
    expect(state).toBe('sending');
    state = syncTransition(state, { type: 'ack', opIds: [], serverVersion: 1 });
    expect(state).toBe('idle');
  });
});

describe('failure paths', () => {
  it('a retryable error goes to retrying, and a flush retries', () => {
    const retrying = syncTransition('sending', { type: 'transportError', retryable: true });
    expect(retrying).toBe('retrying');
    expect(syncTransition(retrying, { type: 'flush' })).toBe('sending');
  });

  it('a permanent error halts in conflict rather than looping forever', () => {
    // A malformed operation is a bug, not a transient condition. Retrying it
    // forever would hide the failure while quietly never syncing.
    expect(syncTransition('sending', { type: 'transportError', retryable: false })).toBe('conflict');
  });

  it('a version conflict halts and requires explicit resolution', () => {
    const conflict = syncTransition('sending', { type: 'versionConflict', serverVersion: 9 });
    expect(conflict).toBe('conflict');
    expect(syncTransition(conflict, { type: 'flush' }), 'flushed out of a conflict').toBe('conflict');
    expect(syncTransition(conflict, { type: 'operationQueued' })).toBe('conflict');
    expect(syncTransition(conflict, { type: 'conflictResolved' })).toBe('idle');
  });

  it('accepts a late ack while retrying', () => {
    // The ack for a request we had already given up on. Treating it as an
    // error would resend an operation the server already has.
    expect(syncTransition('retrying', { type: 'ack', opIds: [], serverVersion: 1 })).toBe('idle');
  });
});

describe('P5 — backoff', () => {
  it('never exceeds the cap, at any attempt', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1000 }), fc.double({ min: 0, max: 1, noNaN: true }), (attempt, r) => {
        const delay = computeRetryDelay(attempt, () => r);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThanOrEqual(RETRY_MAX_MS);
        expect(Number.isFinite(delay), `attempt ${attempt} produced ${delay}`).toBe(true);
      }),
      { numRuns: 400 },
    );
  });

  it('uses FULL jitter — the whole window is reachable', () => {
    // Not "exponential ± a bit". The delay is uniform across [0, ceiling], so
    // clients that failed together do not retry together.
    expect(computeRetryDelay(3, () => 0)).toBe(0);
    expect(computeRetryDelay(3, () => 1)).toBe(retryCeiling(3));
    expect(computeRetryDelay(3, () => 0.5)).toBe(retryCeiling(3) / 2);
  });

  it('grows exponentially until the cap', () => {
    expect(retryCeiling(0)).toBe(RETRY_BASE_MS);
    expect(retryCeiling(1)).toBe(RETRY_BASE_MS * 2);
    expect(retryCeiling(2)).toBe(RETRY_BASE_MS * 4);
    expect(retryCeiling(100)).toBe(RETRY_MAX_MS);
  });

  it('does not overflow to Infinity at a large attempt count', () => {
    // 2 ** 2000 is Infinity, and Infinity × random is NaN — a delay that never
    // fires, which is an offline client that never notices.
    expect(retryCeiling(2000)).toBe(RETRY_MAX_MS);
    expect(computeRetryDelay(2000, () => 0.5)).toBe(RETRY_MAX_MS / 2);
  });
});

describe('isStalled', () => {
  it('is true exactly when sync is waiting on the user or the network', () => {
    expect(isStalled('offline')).toBe(true);
    expect(isStalled('conflict')).toBe(true);
    for (const state of ['idle', 'queued', 'sending', 'retrying'] as const) {
      expect(isStalled(state), state).toBe(false);
    }
  });
});
