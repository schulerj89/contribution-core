/**
 * Document schema — the cross-platform contract.
 *
 * Every field name and type here is part of the wire format and must match on
 * Web, iOS, and Android. See docs/CROSS-PLATFORM.md.
 */

import type { BlockId, DocumentId, MediaId } from './ids.js';

/** Bump when the serialized shape changes in a non-additive way. */
export const SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Marks
// ---------------------------------------------------------------------------

export type MarkType = 'bold' | 'italic' | 'link';

export type Mark =
  | { readonly type: 'bold' }
  | { readonly type: 'italic' }
  | { readonly type: 'link'; readonly href: string };

// ---------------------------------------------------------------------------
// Spans
// ---------------------------------------------------------------------------

/**
 * A run of text sharing identical marks.
 *
 * Invariant (normalized form): adjacent spans never carry equal mark sets, no
 * span is empty, and each span carries at most one mark per type in canonical
 * order (bold, italic, link). An empty block is therefore `spans: []`, not a
 * single empty span.
 *
 * `apply()` restores this invariant after every mutation so that two documents
 * which look the same are structurally equal — otherwise conformance fixtures
 * across platforms could not compare by deep equality.
 */
export interface Span {
  readonly text: string;
  readonly marks: readonly Mark[];
}

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

export type BlockType = 'paragraph' | 'heading' | 'media' | 'poll';

export type HeadingLevel = 1 | 2 | 3;

export interface ParagraphBlock {
  readonly id: BlockId;
  readonly type: 'paragraph';
  readonly spans: readonly Span[];
}

export interface HeadingBlock {
  readonly id: BlockId;
  readonly type: 'heading';
  readonly level: HeadingLevel;
  readonly spans: readonly Span[];
}

/**
 * A media block references media by id. It deliberately does NOT hold upload
 * progress — see docs/MEDIA-PIPELINE.md. Progress is UI state, not document
 * state; conflating them would make every progress tick an undo entry.
 */
export interface MediaBlock {
  readonly id: BlockId;
  readonly type: 'media';
  readonly mediaId: MediaId;
  readonly alt?: string;
  readonly caption?: string;
}

/**
 * A poll. Added in Milestone 10 to TEST the format-extension claim rather than
 * assert it — see docs/TRADEOFFS.md §17 for what the diff actually cost.
 *
 * Options are plain strings, not spans: a poll option is not rich text, and
 * modelling it as spans would drag the whole selection and mark machinery into
 * a surface that has no caret.
 */
export interface PollBlock {
  readonly id: BlockId;
  readonly type: 'poll';
  readonly question: string;
  readonly options: readonly string[];
  /** Hours until the poll closes. Absent means "no deadline". */
  readonly durationHours?: number;
}

export type Block = ParagraphBlock | HeadingBlock | MediaBlock | PollBlock;

/** Blocks that contain editable text. Media blocks do not. */
export type TextBlock = ParagraphBlock | HeadingBlock;

export const isTextBlock = (block: Block): block is TextBlock =>
  block.type === 'paragraph' || block.type === 'heading';

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

/**
 * Flat, ordered block list — not a nested tree.
 *
 * Rationale and the migration path to nesting (`parentId`) are in
 * docs/DOCUMENT-MODEL.md and docs/TRADEOFFS.md §5.
 */
export interface ContributionDocument {
  readonly id: DocumentId;
  readonly schemaVersion: number;
  readonly blocks: readonly Block[];
  /** Increments by exactly 1 per applied operation. Basis for sync conflicts. */
  readonly version: number;
}

// ---------------------------------------------------------------------------
// Positions and selection
// ---------------------------------------------------------------------------

/**
 * A caret location.
 *
 * `offset` counts **UTF-16 code units** within the block's concatenated text,
 * and is block-local rather than document-global. Both choices are load-bearing:
 * block-local offsets keep edit cost proportional to the edited block instead of
 * the document (docs/HOT-PATH.md), and UTF-16 units mean zero conversion against
 * JS strings and DOM selection.
 *
 * Consequence to respect: offsets are NOT grapheme clusters. Grapheme-aware
 * cursor movement belongs in the input adapter, never in this model.
 */
export interface Position {
  readonly blockId: BlockId;
  readonly offset: number;
}

export interface Selection {
  readonly anchor: Position;
  readonly focus: Position;
}

export const isCollapsed = (selection: Selection): boolean =>
  selection.anchor.blockId === selection.focus.blockId &&
  selection.anchor.offset === selection.focus.offset;

/** A normalized, direction-independent range. */
export interface DocumentRange {
  readonly start: Position;
  readonly end: Position;
}
