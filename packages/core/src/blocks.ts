/**
 * Block-level helpers and structural sharing.
 *
 * `replaceBlock` clones the edited block and the block array, sharing every
 * untouched block by reference. That reference identity is what lets the DOM
 * renderer skip unchanged blocks with a `===` check — the whole latency story
 * rests on it (docs/HOT-PATH.md).
 */

import type { Block, ContributionDocument, Position, Span, TextBlock } from './document.js';
import { isTextBlock } from './document.js';
import type { BlockId } from './ids.js';
import { OperationError } from './errors.js';
import { spansLength, spansText } from './spans.js';

/** Media blocks hold no text, so their only valid offset is 0. */
export function blockSpans(block: Block): readonly Span[] {
  return isTextBlock(block) ? block.spans : [];
}

export function blockLength(block: Block): number {
  return isTextBlock(block) ? spansLength(block.spans) : 0;
}

export function blockText(block: Block): string {
  return isTextBlock(block) ? spansText(block.spans) : '';
}

export function documentText(doc: ContributionDocument): string {
  return doc.blocks.map(blockText).join('\n');
}

export function documentCharCount(doc: ContributionDocument): number {
  let total = 0;
  for (const block of doc.blocks) total += blockLength(block);
  return total;
}

export function findBlockIndex(doc: ContributionDocument, blockId: BlockId): number {
  const index = doc.blocks.findIndex((block) => block.id === blockId);
  if (index === -1) {
    throw new OperationError('UNKNOWN_BLOCK', `no block with id "${blockId}"`, { blockId });
  }
  return index;
}

export function getBlock(doc: ContributionDocument, blockId: BlockId): Block {
  return doc.blocks[findBlockIndex(doc, blockId)] as Block;
}

export function getTextBlock(doc: ContributionDocument, blockId: BlockId): TextBlock {
  const block = getBlock(doc, blockId);
  if (!isTextBlock(block)) {
    throw new OperationError(
      'BLOCK_TYPE_MISMATCH',
      `block "${blockId}" is a ${block.type} block and holds no text`,
      { blockId, blockType: block.type },
    );
  }
  return block;
}

export function assertOffsetInBlock(block: Block, offset: number): void {
  const length = blockLength(block);
  if (!Number.isInteger(offset) || offset < 0 || offset > length) {
    throw new OperationError(
      'OFFSET_OUT_OF_RANGE',
      `offset ${offset} is outside block "${block.id}" of length ${length}`,
      { blockId: block.id, offset, length },
    );
  }
}

/** Replaces a block's spans, preserving its type and identity. */
export function withSpans(block: TextBlock, spans: readonly Span[]): TextBlock {
  return block.type === 'heading'
    ? { id: block.id, type: 'heading', level: block.level, spans }
    : { id: block.id, type: 'paragraph', spans };
}

export function replaceBlock(
  doc: ContributionDocument,
  index: number,
  block: Block,
): ContributionDocument {
  const blocks = [...doc.blocks];
  blocks[index] = block;
  return { ...doc, blocks, version: doc.version + 1 };
}

export function spliceBlocks(
  doc: ContributionDocument,
  index: number,
  removeCount: number,
  inserted: readonly Block[],
): ContributionDocument {
  const blocks = [...doc.blocks];
  blocks.splice(index, removeCount, ...inserted);
  return { ...doc, blocks, version: doc.version + 1 };
}

// ---------------------------------------------------------------------------
// Ranges
// ---------------------------------------------------------------------------

export interface ResolvedRange {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startOffset: number;
  readonly endOffset: number;
}

/**
 * Puts a range into document order and validates both endpoints.
 *
 * A range arriving backwards is normal — it just means the user selected right
 * to left — so this normalizes rather than rejecting.
 */
export function resolveRange(
  doc: ContributionDocument,
  start: Position,
  end: Position,
): ResolvedRange {
  const firstIndex = findBlockIndex(doc, start.blockId);
  const secondIndex = findBlockIndex(doc, end.blockId);
  assertOffsetInBlock(doc.blocks[firstIndex] as Block, start.offset);
  assertOffsetInBlock(doc.blocks[secondIndex] as Block, end.offset);

  const reversed =
    secondIndex < firstIndex || (secondIndex === firstIndex && end.offset < start.offset);

  return reversed
    ? {
        startIndex: secondIndex,
        endIndex: firstIndex,
        startOffset: end.offset,
        endOffset: start.offset,
      }
    : {
        startIndex: firstIndex,
        endIndex: secondIndex,
        startOffset: start.offset,
        endOffset: end.offset,
      };
}

/** The `[from, to)` slice of block `index` that a resolved range covers. */
export function rangeWithinBlock(
  doc: ContributionDocument,
  range: ResolvedRange,
  index: number,
): { from: number; to: number } {
  const block = doc.blocks[index] as Block;
  return {
    from: index === range.startIndex ? range.startOffset : 0,
    to: index === range.endIndex ? range.endOffset : blockLength(block),
  };
}
