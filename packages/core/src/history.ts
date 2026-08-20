/**
 * Undo/redo contract.
 *
 * Inversion-based, not snapshot-based: history holds operations and their
 * inverses, so memory is proportional to edits rather than to document size ×
 * edits.
 */

import type { Operation } from './operations.js';
import type { BlockId } from './ids.js';

/**
 * Coalescing window in milliseconds.
 *
 * Part of the cross-platform contract, not a local tuning knob. A client that
 * used 500ms would remove a visibly different amount of text on undo, and users
 * moving between devices would experience it as a bug. Fixed in conformance
 * fixtures (docs/CROSS-PLATFORM.md).
 */
export const COALESCE_WINDOW_MS = 300;

/**
 * One undo step. May contain several operations that were coalesced because
 * they read as a single edit to the user (typing a word).
 */
export interface HistoryEntry {
  readonly operations: readonly Operation[];
  /** Inverses in reverse application order — apply front to back to undo. */
  readonly inverses: readonly Operation[];
  readonly timestamp: number;
  /** Set when every operation targets one block; enables adjacency coalescing. */
  readonly blockId?: BlockId;
}

export interface HistoryState {
  readonly undoStack: readonly HistoryEntry[];
  readonly redoStack: readonly HistoryEntry[];
  /** Open entry accepting coalesced operations, if any. */
  readonly pending?: HistoryEntry;
}

/**
 * Conditions under which a new operation merges into the pending entry rather
 * than opening a new one. ALL must hold:
 *
 *   1. same `blockId`
 *   2. same kind — both InsertText, or both DeleteText (never mixed)
 *   3. adjacent — the new offset continues the previous run
 *   4. within COALESCE_WINDOW_MS of the previous operation
 *
 * Anything else closes the entry: a different operation type, a selection
 * change to another block, a blur, or an explicit `commit()`.
 */
export interface CoalesceDecision {
  readonly merge: boolean;
  readonly reason:
    | 'merged'
    | 'no-pending'
    | 'different-block'
    | 'different-kind'
    | 'not-adjacent'
    | 'window-expired'
    | 'not-coalescable';
}

/** Explicit boundaries that force the pending entry closed. */
export type HistoryBoundaryCause =
  | 'selection-moved'
  | 'blur'
  | 'block-structure-changed'
  | 'explicit-commit'
  | 'remote-operation';
