/**
 * Input intent → operations. PURE: no DOM, no events, no globals.
 *
 * The Milestone 1 contract had `toOperation(event, …): Operation | null`, taking
 * a browser event and returning one operation. Both halves were wrong:
 *
 *   - Taking an `InputEvent` welds the decision logic to the browser. Extracting
 *     an `InputIntent` first makes this function testable without a DOM and
 *     makes `InputIntent` itself the cross-platform contract — a Swift client's
 *     `UITextInput` callbacks produce the same intents, and get the same
 *     operations out.
 *   - One intent routinely produces SEVERAL operations. Typing over a selection
 *     that spans three blocks is a delete, a delete, some block removals, a
 *     merge, and an insert.
 *
 * Returning `null` means "not handled" — the caller must then NOT preventDefault
 * and must resync from the DOM, rather than silently swallowing the input.
 */

import type {
  Block,
  ContributionDocument,
  Mark,
  MarkType,
  Operation,
  Position,
  Selection,
} from '@contribution/core';
import {
  blockLength,
  getMark,
  hasMark,
  isTextBlock,
  resolveRange,
  sliceSpans,
} from '@contribution/core';
import type { BlockId } from '@contribution/core';

export type InputIntent =
  | { readonly kind: 'insertText'; readonly text: string }
  | { readonly kind: 'insertParagraph' }
  | { readonly kind: 'deleteBackward' }
  | { readonly kind: 'deleteForward' }
  | { readonly kind: 'deleteSelection' }
  | { readonly kind: 'toggleMark'; readonly markType: MarkType; readonly href?: string }
  /**
   * Attaching media, and anything else a format inserts whole.
   *
   * Routed through the same `perform` path as typing rather than an
   * apply-operations escape hatch, so attaching a photo produces an undo entry
   * and an oplog append exactly like every other edit. `InsertBlock` carries
   * the block, which is what makes it invertible — see TRADEOFFS §12.
   */
  | { readonly kind: 'insertBlock'; readonly block: Block };

/** Supplies ids for operations that create blocks. Kept outside core so
 *  `apply` stays deterministic (see @contribution/core ids.ts). */
export interface IdSource {
  newBlockId(): BlockId;
}

export function toOperations(
  doc: ContributionDocument,
  selection: Selection,
  intent: InputIntent,
  ids: IdSource,
): Operation[] | null {
  const collapsed =
    selection.anchor.blockId === selection.focus.blockId &&
    selection.anchor.offset === selection.focus.offset;

  switch (intent.kind) {
    case 'insertText': {
      const ops = collapsed ? [] : deleteRangeOps(doc, selection);
      const at = collapsed ? selection.anchor : rangeStart(doc, selection);
      const block = blockById(doc, at.blockId);
      if (!block || !isTextBlock(block)) return null;
      ops.push({ type: 'InsertText', blockId: at.blockId, offset: at.offset, text: intent.text });
      return ops;
    }

    case 'insertParagraph': {
      const ops = collapsed ? [] : deleteRangeOps(doc, selection);
      const at = collapsed ? selection.anchor : rangeStart(doc, selection);
      const block = blockById(doc, at.blockId);
      if (!block || !isTextBlock(block)) return null;
      ops.push({
        type: 'SplitBlock',
        blockId: at.blockId,
        offset: at.offset,
        newBlockId: ids.newBlockId(),
      });
      return ops;
    }

    case 'deleteSelection':
      return collapsed ? [] : deleteRangeOps(doc, selection);

    case 'deleteBackward': {
      if (!collapsed) return deleteRangeOps(doc, selection);
      return deleteBackwardOps(doc, selection.anchor);
    }

    case 'deleteForward': {
      if (!collapsed) return deleteRangeOps(doc, selection);
      return deleteForwardOps(doc, selection.anchor);
    }

    case 'toggleMark':
      return toggleMarkOps(doc, selection, intent.markType, intent.href);

    case 'insertBlock': {
      const ops = collapsed ? [] : deleteRangeOps(doc, selection);
      const at = collapsed ? selection.anchor : rangeStart(doc, selection);
      const index = doc.blocks.findIndex((block) => block.id === at.blockId);
      // Inserted AFTER the block holding the caret. Appended to the end when
      // the caret cannot be resolved, which is better than refusing to attach.
      ops.push({
        type: 'InsertBlock',
        block: intent.block,
        atIndex: index < 0 ? doc.blocks.length : index + 1,
      });
      return ops;
    }

    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Deletion
// ---------------------------------------------------------------------------

/**
 * Delete everything covered by a non-collapsed selection.
 *
 * Ordered so each operation is valid against the document the previous one
 * produced: trim the end block, drop the fully-covered middle blocks (which
 * makes the end block adjacent to the start), trim the start block, then merge.
 */
export function deleteRangeOps(doc: ContributionDocument, selection: Selection): Operation[] {
  const range = resolveRange(doc, selection.anchor, selection.focus);
  const start = doc.blocks[range.startIndex] as Block;
  const end = doc.blocks[range.endIndex] as Block;

  if (range.startIndex === range.endIndex) {
    if (!isTextBlock(start) || range.endOffset === range.startOffset) return [];
    return [
      {
        type: 'DeleteText',
        blockId: start.id,
        offset: range.startOffset,
        length: range.endOffset - range.startOffset,
      },
    ];
  }

  const ops: Operation[] = [];

  if (isTextBlock(end) && range.endOffset > 0) {
    ops.push({ type: 'DeleteText', blockId: end.id, offset: 0, length: range.endOffset });
  }

  // Blocks strictly between the endpoints are fully covered, media included.
  for (let i = range.startIndex + 1; i < range.endIndex; i += 1) {
    ops.push({ type: 'RemoveBlock', blockId: (doc.blocks[i] as Block).id });
  }

  if (isTextBlock(start) && range.startOffset < blockLength(start)) {
    ops.push({
      type: 'DeleteText',
      blockId: start.id,
      offset: range.startOffset,
      length: blockLength(start) - range.startOffset,
    });
  }

  // Media endpoints are boundaries, not covered content — their only valid
  // offset is 0 — so they are neither trimmed nor merged.
  if (isTextBlock(start) && isTextBlock(end)) {
    ops.push({ type: 'MergeBlock', blockId: end.id, intoBlockId: start.id });
  }

  return ops;
}

function deleteBackwardOps(doc: ContributionDocument, at: Position): Operation[] | null {
  const index = doc.blocks.findIndex((block) => block.id === at.blockId);
  if (index === -1) return null;
  const block = doc.blocks[index] as Block;

  if (isTextBlock(block) && at.offset > 0) {
    const text = sliceSpans(block.spans, 0, at.offset)
      .map((span) => span.text)
      .join('');
    const from = previousGraphemeBoundary(text);
    return [
      { type: 'DeleteText', blockId: block.id, offset: from, length: at.offset - from },
    ];
  }

  // At the start of a block: join with what precedes it.
  const previous = doc.blocks[index - 1];
  if (!previous) return [];
  if (!isTextBlock(previous)) {
    // Backspacing past an image removes the image, which is what every editor
    // does and what users expect.
    return [{ type: 'RemoveBlock', blockId: previous.id }];
  }
  if (!isTextBlock(block)) return [{ type: 'RemoveBlock', blockId: block.id }];
  return [{ type: 'MergeBlock', blockId: block.id, intoBlockId: previous.id }];
}

function deleteForwardOps(doc: ContributionDocument, at: Position): Operation[] | null {
  const index = doc.blocks.findIndex((block) => block.id === at.blockId);
  if (index === -1) return null;
  const block = doc.blocks[index] as Block;
  const length = blockLength(block);

  if (isTextBlock(block) && at.offset < length) {
    const rest = sliceSpans(block.spans, at.offset, length)
      .map((span) => span.text)
      .join('');
    const take = nextGraphemeLength(rest);
    return [{ type: 'DeleteText', blockId: block.id, offset: at.offset, length: take }];
  }

  const following = doc.blocks[index + 1];
  if (!following) return [];
  if (!isTextBlock(following)) return [{ type: 'RemoveBlock', blockId: following.id }];
  if (!isTextBlock(block)) return [{ type: 'RemoveBlock', blockId: block.id }];
  return [{ type: 'MergeBlock', blockId: following.id, intoBlockId: block.id }];
}

// ---------------------------------------------------------------------------
// Marks
// ---------------------------------------------------------------------------

/**
 * Toggle semantics: if the ENTIRE selection already carries the mark, remove it;
 * otherwise add it. Deciding per-character instead would make bolding a
 * partly-bold selection un-bold half of it.
 */
function toggleMarkOps(
  doc: ContributionDocument,
  selection: Selection,
  markType: MarkType,
  href: string | undefined,
): Operation[] | null {
  const range = resolveRange(doc, selection.anchor, selection.focus);
  const documentRange = {
    start: { blockId: (doc.blocks[range.startIndex] as Block).id, offset: range.startOffset },
    end: { blockId: (doc.blocks[range.endIndex] as Block).id, offset: range.endOffset },
  };

  if (markType === 'link') {
    if (href === undefined) return [{ type: 'RemoveMark', range: documentRange, markType }];
    return [{ type: 'AddMark', range: documentRange, mark: { type: 'link', href } }];
  }

  const mark: Mark = markType === 'bold' ? { type: 'bold' } : { type: 'italic' };
  return everyCharacterHasMark(doc, range, markType)
    ? [{ type: 'RemoveMark', range: documentRange, markType }]
    : [{ type: 'AddMark', range: documentRange, mark }];
}

function everyCharacterHasMark(
  doc: ContributionDocument,
  range: ReturnType<typeof resolveRange>,
  markType: MarkType,
): boolean {
  let sawText = false;
  for (let i = range.startIndex; i <= range.endIndex; i += 1) {
    const block = doc.blocks[i] as Block;
    if (!isTextBlock(block)) continue;
    const from = i === range.startIndex ? range.startOffset : 0;
    const to = i === range.endIndex ? range.endOffset : blockLength(block);
    for (const span of sliceSpans(block.spans, from, to)) {
      sawText = true;
      if (!hasMark(span.marks, markType)) return false;
    }
  }
  return sawText;
}

/** The href already applied across a selection, if it is uniform. */
export function linkHrefAt(doc: ContributionDocument, selection: Selection): string | null {
  const range = resolveRange(doc, selection.anchor, selection.focus);
  const block = doc.blocks[range.startIndex] as Block;
  if (!isTextBlock(block)) return null;
  const spans = sliceSpans(block.spans, range.startOffset, Math.max(range.startOffset + 1, range.endOffset));
  const first = spans[0];
  if (!first) return null;
  const mark = getMark(first.marks, 'link');
  return mark && mark.type === 'link' ? mark.href : null;
}

// ---------------------------------------------------------------------------
// Grapheme boundaries
// ---------------------------------------------------------------------------

/**
 * Grapheme awareness lives HERE, in the adapter — never in the model.
 *
 * Core offsets are UTF-16 code units because that is what JS strings and DOM
 * selection use natively, so the hot path needs no conversion. The cost is that
 * a naive backspace splits an emoji in half. `Intl.Segmenter` is the fix, at
 * exactly the layer the docs say it belongs (docs/TRADEOFFS.md §7).
 */
const segmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

export function previousGraphemeBoundary(textBefore: string): number {
  if (textBefore.length === 0) return 0;
  if (segmenter) {
    let last = 0;
    for (const { index } of segmenter.segment(textBefore)) last = index;
    return last;
  }
  // Fallback: at minimum, never split a surrogate pair.
  const codeUnit = textBefore.charCodeAt(textBefore.length - 1);
  const isLowSurrogate = codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
  return Math.max(0, textBefore.length - (isLowSurrogate ? 2 : 1));
}

export function nextGraphemeLength(textAfter: string): number {
  if (textAfter.length === 0) return 0;
  if (segmenter) {
    for (const { segment } of segmenter.segment(textAfter)) return segment.length;
  }
  const codeUnit = textAfter.charCodeAt(0);
  const isHighSurrogate = codeUnit >= 0xd800 && codeUnit <= 0xdbff;
  return Math.min(textAfter.length, isHighSurrogate ? 2 : 1);
}

// ---------------------------------------------------------------------------

function blockById(doc: ContributionDocument, blockId: BlockId): Block | undefined {
  return doc.blocks.find((block) => block.id === blockId);
}

function rangeStart(doc: ContributionDocument, selection: Selection): Position {
  const range = resolveRange(doc, selection.anchor, selection.focus);
  return { blockId: (doc.blocks[range.startIndex] as Block).id, offset: range.startOffset };
}
