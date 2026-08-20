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

import type { BlockId, ClientId, MediaId, OpId } from './ids.js';
import type {
  BlockType,
  ContributionDocument,
  DocumentRange,
  HeadingLevel,
  Mark,
  MarkType,
  Span,
} from './document.js';

export type OperationType =
  | 'InsertText'
  | 'DeleteText'
  | 'SplitBlock'
  | 'MergeBlock'
  | 'SetBlockType'
  | 'AddMark'
  | 'RemoveMark'
  | 'InsertMedia'
  | 'RemoveBlock';

export interface InsertTextOp {
  readonly type: 'InsertText';
  readonly blockId: BlockId;
  readonly offset: number;
  readonly text: string;
  /** Marks for the inserted run. Omitted means "inherit from insertion point". */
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

export interface SetBlockTypeOp {
  readonly type: 'SetBlockType';
  readonly blockId: BlockId;
  readonly blockType: Extract<BlockType, 'paragraph' | 'heading'>;
  readonly level?: HeadingLevel;
}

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

export interface InsertMediaOp {
  readonly type: 'InsertMedia';
  /** Caller-supplied id for the new block. */
  readonly blockId: BlockId;
  readonly mediaId: MediaId;
  /** Insert position by index, so the op is replayable without DOM context. */
  readonly atIndex: number;
  readonly alt?: string;
  readonly caption?: string;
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
  | InsertMediaOp
  | RemoveBlockOp;

/**
 * Result of applying an operation.
 *
 * The inverse is produced by `apply` rather than derived later, because
 * inverting correctly requires the pre-state — deleting text needs to know
 * which text (and which marks) were removed in order to restore them.
 */
export interface ApplyResult {
  readonly doc: ContributionDocument;
  readonly inverse: Operation;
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

/**
 * Restored spans captured for inversion of destructive operations.
 * Carried inside inverse ops so undo restores marks, not just characters.
 */
export type RestoredContent = readonly Span[];
