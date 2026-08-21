/**
 * The upload state machine. Pure, total, and part of the cross-platform
 * contract — the states and transitions must match on Web, iOS, and Android.
 *
 * Lives here rather than in `core` for one concrete reason: `UploadEvent`
 * carries a `File`, which is a DOM type, and `core` has no DOM lib and no
 * dependencies. The machine is nevertheless conformance-pinned the same way
 * `syncTransition` is — see fixtures/upload/.
 *
 * ## A gap in the Milestone 1 contract
 *
 * The original event union could not reach `chunking`: it had `select`
 * (→ `selected`) and `chunked` (chunking → uploading), but nothing to start
 * hashing. `chunking` was an unreachable state. `beginUpload` closes that.
 *
 * The two-step select → beginUpload is worth keeping rather than collapsing
 * into one: attaching a file shows a local preview immediately, and hashing a
 * large file is expensive enough that starting it before the user has decided
 * to keep the attachment is wasted work.
 */

import type { UploadEvent, UploadState } from './index.js';

/**
 * Total: every (state, event) pair yields a state.
 *
 * An event that makes no sense in the current state returns that state
 * unchanged rather than throwing. A late chunk ack arriving after the network
 * dropped must not be able to wedge an upload — a wedged upload silently
 * blocks publish forever, and the user is given no way to understand why.
 */
export function uploadTransition(state: UploadState, event: UploadEvent): UploadState {
  // Cancel outranks everything except a finished upload. Removing an
  // attachment must always be possible, including mid-flight.
  if (event.type === 'cancel') return state === 'complete' ? 'complete' : 'idle';

  // A fatal error is fatal from anywhere an upload is live. `complete` is
  // excluded deliberately: the bytes are already durable on the server, and
  // demoting a finished upload would block publish on work that is done.
  if (event.type === 'fatal') return state === 'complete' ? 'complete' : 'failed';

  switch (state) {
    case 'idle':
      return event.type === 'select' ? 'selected' : 'idle';

    case 'selected':
      return event.type === 'beginUpload' ? 'chunking' : 'selected';

    case 'chunking':
      // Losing the network while hashing does not interrupt anything — hashing
      // is local. The upload continues to `uploading`, which is where the
      // absent network is actually discovered.
      return event.type === 'chunked' ? 'uploading' : 'chunking';

    case 'uploading':
      switch (event.type) {
        case 'allChunksAcked':
          return 'finalizing';
        case 'networkLost':
          return 'interrupted';
        // A chunk ack keeps us uploading. The machine deliberately does not
        // count chunks: "are we done?" is a fact about the manifest, not about
        // the protocol, so the manager dispatches `allChunksAcked` rather than
        // the machine guessing. Keeping the count out is what makes this
        // function total and testable without a manifest.
        default:
          return 'uploading';
      }

    case 'interrupted':
      return event.type === 'reconnect' ? 'resuming' : 'interrupted';

    case 'resuming':
      switch (event.type) {
        case 'serverManifest':
          return 'uploading';
        case 'networkLost':
          return 'interrupted';
        default:
          return 'resuming';
      }

    case 'finalizing':
      switch (event.type) {
        case 'finalized':
          return 'complete';
        // Finalization is a network call like any other, so it can be
        // interrupted and resumed rather than failing the whole upload after
        // every chunk already landed.
        case 'networkLost':
          return 'interrupted';
        default:
          return 'finalizing';
      }

    case 'complete':
      // Terminal. Re-acked chunks and duplicate finalize responses are
      // expected under at-least-once delivery and must be inert.
      return 'complete';

    case 'failed':
      // Retry re-enters chunking: the manifest may be stale, and rehashing is
      // cheap next to uploading the wrong bytes.
      return event.type === 'beginUpload' ? 'chunking' : 'failed';
  }
}

/** States from which no event other than `cancel` can make progress. */
export const isTerminal = (state: UploadState): boolean => state === 'complete';

/** Whether an upload in this state still blocks publish. */
export const blocksPublish = (state: UploadState): boolean =>
  state !== 'complete' && state !== 'idle';
