/**
 * The operation set — the heart of the cross-platform contract.
 *
 * Operations are DATA: serializable structs, no closures, no functions. That
 * single property is what lets the same values serve as the undo stack, the
 * persistence log, the sync payload, and the test fixtures. Offline replay and
 * cross-platform conformance both depend on it.
 *
 * Adding an operation is a breaking wire-format change: a client that receives
 * an operation it cannot apply cannot replay the log. Treat this union as
 * versioned API, not as an internal detail.
 */

import type { BlockId, ClientId, OpId } from './ids.js';
import type {
  Block,
  ContributionDocument,
  DocumentRange,
  HeadingLevel,
  Mark,
  MarkType,
} from './document.js';

export type OperationType =
  | 'InsertText'
  | 'DeleteText'
  | 'SplitBlock'
  | 'MergeBlock'
  | 'SetBlockType'
  | 'AddMark'
  | 'RemoveMark'
  | 'InsertBlock'
  | 'RemoveBlock';

export interface InsertTextOp {
  readonly type: 'InsertText';
  readonly blockId: BlockId;
  readonly offset: number;
  readonly text: string;
  /**
   * Marks for the inserted run. Omitted means "inherit from the insertion
   * point", which is what typing inside a bold run should do.
   */
  readonly marks?: readonly Mark[];
}

export interface DeleteTextOp {
  readonly type: 'DeleteText';
  readonly blockId: BlockId;
  readonly offset: number;
  readonly length: number;
}

export interface SplitBlockOp {
  readonly type: 'SplitBlock';
  readonly blockId: BlockId;
  readonly offset: number;
  /**
   * Supplied by the caller, never minted inside `apply`. This is what keeps
   * replay deterministic — see docs/DOCUMENT-MODEL.md.
   */
  readonly newBlockId: BlockId;
}

export interface MergeBlockOp {
  readonly type: 'MergeBlock';
  /** The block being absorbed and removed. */
  readonly blockId: BlockId;
  /** The block that receives its content. Must immediately precede `blockId`. */
  readonly intoBlockId: BlockId;
}

/**
 * Discriminated so a heading can never exist without a level. The alternative
 * — an optional `level` — pushes a "which level did they mean?" decision into
 * every platform's apply(), which is exactly how clients drift apart.
 */
export type SetBlockTypeOp =
  | { readonly type: 'SetBlockType'; readonly blockId: BlockId; readonly blockType: 'paragraph' }
  | {
      readonly type: 'SetBlockType';
      readonly blockId: BlockId;
      readonly blockType: 'heading';
      readonly level: HeadingLevel;
    };

export interface AddMarkOp {
  readonly type: 'AddMark';
  readonly range: DocumentRange;
  readonly mark: Mark;
}

export interface RemoveMarkOp {
  readonly type: 'RemoveMark';
  readonly range: DocumentRange;
  readonly markType: MarkType;
}

/**
 * Insert a fully-formed block at an index.
 *
 * This replaces the narrower `InsertMedia` from the Milestone 1 sketch. Two
 * reasons, both found by writing apply():
 *
 *   1. `RemoveBlock` must be invertible, and restoring a deleted paragraph
 *      requires an operation that carries its content. Nothing in the original
 *      set could do that, so RemoveBlock was silently not invertible.
 *   2. It is the natural partner to `ContributionFormat.createBlock()` — a new
 *      format inserts its block through the same op as every other format,
 *      rather than each format needing a bespoke insert operation.
 *
 * Attaching media is `InsertBlock` with a MediaBlock. See docs/TRADEOFFS.md §12.
 */
export interface InsertBlockOp {
  readonly type: 'InsertBlock';
  readonly block: Block;
  readonly atIndex: number;
}

export interface RemoveBlockOp {
  readonly type: 'RemoveBlock';
  readonly blockId: BlockId;
}

export type Operation =
  | InsertTextOp
  | DeleteTextOp
  | SplitBlockOp
  | MergeBlockOp
  | SetBlockTypeOp
  | AddMarkOp
  | RemoveMarkOp
  | InsertBlockOp
  | RemoveBlockOp;

/**
 * Result of applying an operation.
 *
 * `inverse` is a LIST, applied front to back to undo. A single operation is not
 * always invertible by a single operation, which the Milestone 1 sketch got
 * wrong. Three real cases:
 *
 *   - Deleting text that spans several mark runs ("**bo**ld") cannot be
 *     restored by one InsertText, which carries one mark set.
 *   - AddMark over a range that was partly marked already inverts to several
 *     RemoveMark ops on the sub-ranges that actually changed.
 *   - Merging a paragraph into a heading inverts to SplitBlock *and* a
 *     SetBlockType to restore the absorbed block's original type.
 *
 * Inverses are computed by `apply` rather than derived later because inverting
 * correctly requires the pre-state.
 */
export interface ApplyResult {
  readonly doc: ContributionDocument;
  readonly inverse: readonly Operation[];
}

/**
 * An operation as it exists in the persistence log and sync queue.
 *
 * Envelope fields are deliberately separate from the operation itself: `core`
 * defines what an edit means, and `sync`/`persistence` decide how it travels.
 */
export interface LoggedOperation {
  readonly opId: OpId;
  readonly clientId: ClientId;
  /** Monotonic per-draft sequence number, assigned locally. */
  readonly seq: number;
  /** Document version this op was authored against. Basis for conflict detection. */
  readonly baseVersion: number;
  readonly op: Operation;
  /** Epoch millis. Injected by the caller — core owns no clock. */
  readonly createdAt: number;
}
