/**
 * Undo/redo.
 *
 * Inversion-based, not snapshot-based: history holds operations and their
 * inverses, so memory is proportional to edits rather than to document size ×
 * edits.
 *
 * Implemented as pure functions over an immutable HistoryState rather than a
 * stateful class — the editor holds the state, and every transition is
 * trivially testable and replayable.
 */

import type { Operation } from './operations.js';
import type { ContributionDocument } from './document.js';
import { apply } from './apply.js';

/**
 * Coalescing window in milliseconds.
 *
 * Part of the cross-platform contract, not a local tuning knob. A client using
 * 500ms would remove a visibly different amount of text on undo, and a user
 * moving between devices would experience it as a bug.
 */
export const COALESCE_WINDOW_MS = 300;

/**
 * Ceiling on operations merged into ONE undo entry.
 *
 * Two problems without it, both measured. Merging rebuilds the entry's arrays,
 * so the cost is O(n) per keystroke and O(n²) over a burst: 0.0075 ms/keystroke
 * at the start of a paragraph, 0.0278 ms by keystroke 8000 — inside the input
 * task, and the fastest-growing term in it. And the entry itself is unbounded;
 * 8000 uninterrupted keystrokes held 16,000 operations in memory.
 *
 * The window slides (it is measured from the previous operation, not the entry
 * start), so continuous typing never closes an entry on its own. This is the
 * only thing that does.
 *
 * 200 is generous: at ~8 characters/second it is ~25 seconds of typing with no
 * pause longer than 300 ms and no caret movement. Reaching it means undo
 * removes a large chunk at once, which is the accepted cost of bounding both
 * the copy and the memory.
 *
 * Part of the cross-platform contract — a client with a different ceiling
 * removes a different amount of text on undo.
 */
export const MAX_COALESCED_OPS = 200;

/**
 * Ceiling on undo entries retained.
 *
 * Without it the stack grows for the lifetime of the draft. The oldest entries
 * are dropped, so undo reaches back a bounded distance rather than forever —
 * standard editor behaviour, and the alternative is unbounded memory.
 */
export const MAX_UNDO_ENTRIES = 200;

/**
 * One undo step. May hold several operations that were coalesced because they
 * read as a single edit to the user (typing a word).
 */
export interface HistoryEntry {
  readonly operations: readonly Operation[];
  /** Already in undo order — apply front to back to revert the entry. */
  readonly inverses: readonly Operation[];
  readonly timestamp: number;
}

export interface HistoryState {
  readonly undoStack: readonly HistoryEntry[];
  readonly redoStack: readonly HistoryEntry[];
  /** Open entry still accepting coalesced operations. */
  readonly pending: HistoryEntry | null;
}

export const emptyHistory: HistoryState = {
  undoStack: [],
  redoStack: [],
  pending: null,
};

export type CoalesceReason =
  | 'merged'
  | 'no-pending'
  | 'different-block'
  | 'different-kind'
  | 'not-adjacent'
  | 'window-expired'
  | 'entry-full'
  | 'not-coalescable';

export interface CoalesceDecision {
  readonly merge: boolean;
  readonly reason: CoalesceReason;
}

/**
 * Should `op` join the pending entry, or start a new one?
 *
 * Exported because these exact rules are the cross-platform contract and are
 * asserted directly by conformance fixtures — not just observed through undo.
 */
export function decideCoalesce(
  state: HistoryState,
  op: Operation,
  timestamp: number,
): CoalesceDecision {
  const pending = state.pending;
  if (!pending) return { merge: false, reason: 'no-pending' };

  if (op.type !== 'InsertText' && op.type !== 'DeleteText') {
    return { merge: false, reason: 'not-coalescable' };
  }

  const last = pending.operations[pending.operations.length - 1];
  if (!last || (last.type !== 'InsertText' && last.type !== 'DeleteText')) {
    return { merge: false, reason: 'not-coalescable' };
  }
  if (last.type !== op.type) return { merge: false, reason: 'different-kind' };
  if (last.blockId !== op.blockId) return { merge: false, reason: 'different-block' };
  if (timestamp - pending.timestamp > COALESCE_WINDOW_MS) {
    return { merge: false, reason: 'window-expired' };
  }

  // Bounded merge. See MAX_COALESCED_OPS: an unbounded entry makes every
  // subsequent keystroke in the burst more expensive than the last.
  if (pending.operations.length >= MAX_COALESCED_OPS) {
    return { merge: false, reason: 'entry-full' };
  }

  if (last.type === 'InsertText' && op.type === 'InsertText') {
    // Typing forward: each insert continues where the last one ended.
    return op.offset === last.offset + last.text.length
      ? { merge: true, reason: 'merged' }
      : { merge: false, reason: 'not-adjacent' };
  }

  if (last.type === 'DeleteText' && op.type === 'DeleteText') {
    // Backspace walks backwards; forward-delete repeats at the same offset.
    const backspace = op.offset + op.length === last.offset;
    const forwardDelete = op.offset === last.offset;
    return backspace || forwardDelete
      ? { merge: true, reason: 'merged' }
      : { merge: false, reason: 'not-adjacent' };
  }

  return { merge: false, reason: 'not-coalescable' };
}

/**
 * Record an applied operation.
 *
 * `timestamp` is a parameter because core owns no clock (docs/ARCHITECTURE.md
 * §1) — which also makes coalescing boundaries directly testable instead of
 * requiring fake timers.
 */
export function recordOperation(
  state: HistoryState,
  op: Operation,
  inverses: readonly Operation[],
  timestamp: number,
): HistoryState {
  // An empty inverse means the operation changed nothing — an empty InsertText,
  // a zero-length DeleteText, or bolding a selection that is already bold.
  // Recording it would be actively harmful in two ways: it clears the redo
  // stack, destroying a live redo branch after an operation the user cannot
  // see; and it opens an undo entry that replays zero operations, so the next
  // Ctrl+Z visibly does nothing. Clicking Bold with a collapsed caret is an
  // entirely ordinary interaction, so this is reachable in normal use.
  //
  // `apply` still advances `version` for these, which is correct and separate:
  // version counts operations, history counts user-visible changes.
  if (inverses.length === 0) return state;

  const decision = decideCoalesce(state, op, timestamp);

  if (decision.merge && state.pending) {
    const pending = state.pending;
    return {
      undoStack: state.undoStack,
      redoStack: [],
      pending: {
        operations: [...pending.operations, op],
        // Newest inverse first: undoing the entry must reverse the most recent
        // operation before the ones underneath it.
        inverses: [...inverses, ...pending.inverses],
        timestamp,
      },
    };
  }

  const appended = state.pending ? [...state.undoStack, state.pending] : state.undoStack;
  // Drop the oldest entries rather than letting the stack grow for the life of
  // the draft. Undo reaches back a bounded distance; memory stays bounded.
  const committed =
    appended.length > MAX_UNDO_ENTRIES ? appended.slice(appended.length - MAX_UNDO_ENTRIES) : appended;

  return {
    undoStack: committed,
    // Any new edit invalidates the redo branch.
    redoStack: [],
    pending: {
      operations: [op],
      inverses: [...inverses],
      timestamp,
    },
  };
}

/** Close the pending entry. Called on selection change, blur, or explicitly. */
export function commitPending(state: HistoryState): HistoryState {
  if (!state.pending) return state;
  return {
    undoStack: [...state.undoStack, state.pending],
    redoStack: state.redoStack,
    pending: null,
  };
}

export function canUndo(state: HistoryState): boolean {
  return state.pending !== null || state.undoStack.length > 0;
}

export function canRedo(state: HistoryState): boolean {
  return state.redoStack.length > 0;
}

export interface HistoryResult {
  readonly doc: ContributionDocument;
  readonly history: HistoryState;
  /** The operations actually applied — the editor uses these to move the caret. */
  readonly applied: readonly Operation[];
}

/** Undo one entry. Returns null when there is nothing to undo. */
export function undo(doc: ContributionDocument, state: HistoryState): HistoryResult | null {
  const committed = commitPending(state);
  const entry = committed.undoStack[committed.undoStack.length - 1];
  if (!entry) return null;

  let next = doc;
  const applied: Operation[] = [];
  for (const inverse of entry.inverses) {
    const result = apply(next, inverse);
    next = result.doc;
    applied.push(inverse);
  }

  return {
    doc: next,
    history: {
      undoStack: committed.undoStack.slice(0, -1),
      redoStack: [...committed.redoStack, entry],
      pending: null,
    },
    applied,
  };
}

/** Redo one entry by re-applying its original operations in order. */
export function redo(doc: ContributionDocument, state: HistoryState): HistoryResult | null {
  const entry = state.redoStack[state.redoStack.length - 1];
  if (!entry) return null;

  let next = doc;
  const applied: Operation[] = [];
  for (const op of entry.operations) {
    const result = apply(next, op);
    next = result.doc;
    applied.push(op);
  }

  return {
    doc: next,
    history: {
      undoStack: [...state.undoStack, entry],
      redoStack: state.redoStack.slice(0, -1),
      pending: null,
    },
    applied,
  };
}

/** Number of discrete undo steps available — what fixtures assert on. */
export function undoEntryCount(state: HistoryState): number {
  return state.undoStack.length + (state.pending ? 1 : 0);
}

