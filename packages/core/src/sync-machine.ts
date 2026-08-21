/**
 * The sync state machine. Pure, total, and part of the cross-platform contract.
 *
 * Lives in `core` rather than in `sync` because the STATES and TRANSITIONS must
 * match on Web, iOS, and Android — a client that retries differently or shows a
 * different status for the same condition is a different product. The transport
 * that drives the machine is emphatically not shared.
 *
 * Deliberately knows nothing about queue depth. "Is there more to send?" is a
 * fact about the queue, not about the protocol, so the engine answers it by
 * dispatching `operationQueued` rather than the machine guessing. Keeping that
 * out is what makes this function total and testable without a queue.
 */

import { RETRY_BASE_MS, RETRY_MAX_MS } from './draft.js';
import type { SyncEvent, SyncState } from './draft.js';

/**
 * Total: every (state, event) pair yields a state.
 *
 * An event that makes no sense in the current state returns that state
 * unchanged rather than throwing. A malformed or out-of-order event — a late
 * ack after going offline, say — must not be able to wedge sync, because a
 * wedged sync silently stops backing the user's work up.
 */
export function syncTransition(state: SyncState, event: SyncEvent): SyncState {
  // Connectivity outranks everything: losing the network from any state means
  // offline, and no in-flight request can change that.
  if (event.type === 'connectivity') {
    if (!event.online) return 'offline';
    // Coming back online lands in `idle`. The engine follows with
    // `operationQueued` if anything is waiting — see the note above.
    return state === 'offline' ? 'idle' : state;
  }

  switch (state) {
    case 'offline':
      // Edits made offline still queue; the machine simply stays offline.
      return 'offline';

    case 'idle':
      return event.type === 'operationQueued' ? 'queued' : 'idle';

    case 'queued':
      if (event.type === 'flush') return 'sending';
      return 'queued';

    case 'sending':
      switch (event.type) {
        case 'ack':
          return 'idle';
        case 'transportError':
          // A retryable error is transient; a permanent one means sync cannot
          // proceed without intervention, which is what `conflict` denotes.
          return event.retryable ? 'retrying' : 'conflict';
        case 'versionConflict':
          return 'conflict';
        default:
          return 'sending';
      }

    case 'retrying':
      if (event.type === 'flush') return 'sending';
      if (event.type === 'ack') return 'idle';
      return 'retrying';

    case 'conflict':
      // Only an explicit resolution leaves this state. New operations keep
      // queueing behind it rather than being lost.
      return event.type === 'conflictResolved' ? 'idle' : 'conflict';
  }
}

/**
 * Exponential backoff with FULL jitter.
 *
 *   delay = random() × min(RETRY_MAX_MS, RETRY_BASE_MS × 2^attempt)
 *
 * Full jitter rather than a fixed exponential, because the failure mode this
 * protects against is correlated: when a shared backend drops, every client
 * that lost it retries on the same schedule and returns as a thundering herd.
 * Spreading each client uniformly across its window is the cheapest fix.
 *
 * `random` is a parameter because core owns no randomness — which also makes
 * the bounds directly testable rather than statistically inferred.
 */
export function computeRetryDelay(attempt: number, random: () => number): number {
  const exponent = Math.min(attempt, 32); // guard against 2^large → Infinity
  const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** exponent);
  return random() * ceiling;
}

/** The ceiling for an attempt, without jitter. Exposed for the HUD. */
export function retryCeiling(attempt: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempt, 32));
}

/** States in which sync is waiting on the user or the network, not working. */
export function isStalled(state: SyncState): boolean {
  return state === 'offline' || state === 'conflict';
}
