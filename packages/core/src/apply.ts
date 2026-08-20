/**
 * apply(doc, op) -> { doc, inverse }
 *
 * The one function every other part of the system is defined against. It must
 * be:
 *
 *   PURE          — `doc` is never mutated; two calls with equal inputs give
 *                   deep-equal outputs.
 *   DETERMINISTIC — no clock, no randomness, no id generation. Ids arrive
 *                   inside the operation, so replaying a log twice on any
 *                   platform produces the identical document.
 *   INVERTIBLE    — the returned inverse list, applied front to back, restores
 *                   the exact prior document.
 *   TOTAL OR LOUD — invalid operations throw OperationError. They never clamp:
 *                   a clamped op yields a plausible-but-wrong document that
 *                   then replays, persists, and syncs (docs/DOCUMENT-MODEL.md).
 *
 * These are enforced as property tests, not just asserted here.
 */

import type { Block, ContributionDocument, Mark, Span, TextBlock } from './document.js';
import { isTextBlock } from './document.js';
import type {
  AddMarkOp,
  ApplyResult,
  DeleteTextOp,
  InsertBlockOp,
  InsertTextOp,
  MergeBlockOp,
  Operation,
  RemoveBlockOp,
  RemoveMarkOp,
  SetBlockTypeOp,
  SplitBlockOp,
} from './operations.js';
import { OperationError } from './errors.js';
import {
  asTextBlock,
  assertOffsetInBlock,
  blockLength,
  findBlockIndex,
  rangeWithinBlock,
  replaceBlock,
  resolveRange,
  spliceBlocks,
  withSpans,
} from './blocks.js';
import {
  deleteSpansAt,
  insertSpansAt,
  mapMarksInRange,
  markRuns,
  marksAtOffset,
  normalizeMarks,
  normalizeSpans,
  sliceSpans,
  spansLength,
  withMark,
  withoutMark,
} from './spans.js';
import { deserializeBlock } from './serialize.js';

export function apply(doc: ContributionDocument, op: Operation): ApplyResult {
  switch (op.type) {
    case 'InsertText':
      return applyInsertText(doc, op);
    case 'DeleteText':
      return applyDeleteText(doc, op);
    case 'SplitBlock':
      return applySplitBlock(doc, op);
    case 'MergeBlock':
      return applyMergeBlock(doc, op);
    case 'SetBlockType':
      return applySetBlockType(doc, op);
    case 'AddMark':
      return applyAddMark(doc, op);
    case 'RemoveMark':
      return applyRemoveMark(doc, op);
    case 'InsertBlock':
      return applyInsertBlock(doc, op);
    case 'RemoveBlock':
      return applyRemoveBlock(doc, op);
    default: {
      const exhaustive: never = op;
      throw new OperationError('UNSUPPORTED_OPERATION', `unknown operation`, {
        op: exhaustive,
      });
    }
  }
}

/** Fold a list of operations. Used by replay and by the conformance runner. */
export function applyAll(
  doc: ContributionDocument,
  ops: readonly Operation[],
): ContributionDocument {
  let current = doc;
  for (const op of ops) current = apply(current, op).doc;
  return current;
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

function applyInsertText(doc: ContributionDocument, op: InsertTextOp): ApplyResult {
  const index = findBlockIndex(doc, op.blockId);
  const block = asTextBlock(doc.blocks[index] as Block);
  assertOffsetInBlock(block, op.offset);

  if (op.text.length === 0) {
    // A no-op still advances version so that version tracks operation count,
    // which the sync layer relies on for conflict detection.
    return { doc: replaceBlock(doc, index, block), inverse: [] };
  }

  const marks = normalizeMarks(op.marks ?? marksAtOffset(block.spans, op.offset));
  const spans = insertSpansAt(block.spans, op.offset, [{ text: op.text, marks }]);

  return {
    doc: replaceBlock(doc, index, withSpans(block, spans)),
    inverse: [
      { type: 'DeleteText', blockId: op.blockId, offset: op.offset, length: op.text.length },
    ],
  };
}

function applyDeleteText(doc: ContributionDocument, op: DeleteTextOp): ApplyResult {
  const index = findBlockIndex(doc, op.blockId);
  const block = asTextBlock(doc.blocks[index] as Block);
  assertOffsetInBlock(block, op.offset);

  if (!Number.isInteger(op.length) || op.length < 0) {
    throw new OperationError('INVALID_RANGE', `delete length must be a non-negative integer`, {
      length: op.length,
    });
  }
  const end = op.offset + op.length;
  if (end > blockLength(block)) {
    throw new OperationError(
      'OFFSET_OUT_OF_RANGE',
      `delete of ${op.length} at ${op.offset} exceeds block "${op.blockId}"`,
      { blockId: op.blockId, offset: op.offset, length: op.length },
    );
  }
  if (op.length === 0) {
    return { doc: replaceBlock(doc, index, block), inverse: [] };
  }

  // Captured BEFORE the mutation: restoring marked text needs the pre-state.
  const removed = sliceSpans(block.spans, op.offset, end);
  const spans = deleteSpansAt(block.spans, op.offset, op.length);

  return {
    doc: replaceBlock(doc, index, withSpans(block, spans)),
    inverse: insertsForSpans(op.blockId, op.offset, removed),
  };
}

/**
 * Rebuild a run of marked text as a sequence of InsertText ops.
 *
 * One op per mark run, at increasing offsets, so applying them in order
 * reconstructs the original spans exactly. This is why `inverse` is a list.
 */
function insertsForSpans(
  blockId: InsertTextOp['blockId'],
  offset: number,
  spans: readonly Span[],
): Operation[] {
  const ops: Operation[] = [];
  let cursor = offset;
  for (const span of spans) {
    ops.push({
      type: 'InsertText',
      blockId,
      offset: cursor,
      text: span.text,
      marks: span.marks,
    });
    cursor += span.text.length;
  }
  return ops;
}

// ---------------------------------------------------------------------------
// Block structure
// ---------------------------------------------------------------------------

function applySplitBlock(doc: ContributionDocument, op: SplitBlockOp): ApplyResult {
  const index = findBlockIndex(doc, op.blockId);
  const block = asTextBlock(doc.blocks[index] as Block);
  assertOffsetInBlock(block, op.offset);

  if (doc.blocks.some((existing) => existing.id === op.newBlockId)) {
    throw new OperationError(
      'INVALID_RANGE',
      `newBlockId "${op.newBlockId}" already exists in the document`,
      { newBlockId: op.newBlockId },
    );
  }

  const total = spansLength(block.spans);
  const head = withSpans(block, sliceSpans(block.spans, 0, op.offset));
  const tailSpans = sliceSpans(block.spans, op.offset, total);

  // Both halves keep the original block type. Demoting a split heading to a
  // paragraph is a nicer default, but it is an input-adapter decision: core
  // stays mechanical so the operation means one thing on every platform.
  const tail: TextBlock =
    block.type === 'heading'
      ? { id: op.newBlockId, type: 'heading', level: block.level, spans: tailSpans }
      : { id: op.newBlockId, type: 'paragraph', spans: tailSpans };

  return {
    doc: spliceBlocks(doc, index, 1, [head, tail]),
    inverse: [{ type: 'MergeBlock', blockId: op.newBlockId, intoBlockId: op.blockId }],
  };
}

function applyMergeBlock(doc: ContributionDocument, op: MergeBlockOp): ApplyResult {
  const targetIndex = findBlockIndex(doc, op.intoBlockId);
  const candidate = doc.blocks[targetIndex + 1];

  if (!candidate || candidate.id !== op.blockId) {
    // Scan for the source only on the failure path, so an unknown block still
    // reports UNKNOWN_BLOCK rather than a misleading NOT_ADJACENT.
    const sourceIndex = findBlockIndex(doc, op.blockId);
    throw new OperationError(
      'NOT_ADJACENT',
      `block "${op.blockId}" must immediately follow "${op.intoBlockId}" to merge`,
      { blockId: op.blockId, intoBlockId: op.intoBlockId, sourceIndex, targetIndex },
    );
  }

  const target = asTextBlock(doc.blocks[targetIndex] as Block);
  const source = asTextBlock(candidate);
  const splitOffset = spansLength(target.spans);
  const merged = withSpans(target, normalizeSpans([...target.spans, ...source.spans]));

  // Restoring the absorbed block's type needs a second op — a heading merged
  // into a paragraph would otherwise come back as a paragraph.
  const inverse: Operation[] = [
    { type: 'SplitBlock', blockId: op.intoBlockId, offset: splitOffset, newBlockId: op.blockId },
  ];
  if (source.type !== target.type) {
    inverse.push(
      source.type === 'heading'
        ? { type: 'SetBlockType', blockId: op.blockId, blockType: 'heading', level: source.level }
        : { type: 'SetBlockType', blockId: op.blockId, blockType: 'paragraph' },
    );
  } else if (source.type === 'heading' && target.type === 'heading' && source.level !== target.level) {
    inverse.push({
      type: 'SetBlockType',
      blockId: op.blockId,
      blockType: 'heading',
      level: source.level,
    });
  }

  return { doc: spliceBlocks(doc, targetIndex, 2, [merged]), inverse };
}

function applySetBlockType(doc: ContributionDocument, op: SetBlockTypeOp): ApplyResult {
  const index = findBlockIndex(doc, op.blockId);
  const block = asTextBlock(doc.blocks[index] as Block);

  const next: TextBlock =
    op.blockType === 'heading'
      ? { id: block.id, type: 'heading', level: op.level, spans: block.spans }
      : { id: block.id, type: 'paragraph', spans: block.spans };

  const inverse: Operation =
    block.type === 'heading'
      ? { type: 'SetBlockType', blockId: op.blockId, blockType: 'heading', level: block.level }
      : { type: 'SetBlockType', blockId: op.blockId, blockType: 'paragraph' };

  return { doc: replaceBlock(doc, index, next), inverse: [inverse] };
}

function applyInsertBlock(doc: ContributionDocument, op: InsertBlockOp): ApplyResult {
  if (!Number.isInteger(op.atIndex) || op.atIndex < 0 || op.atIndex > doc.blocks.length) {
    throw new OperationError(
      'INDEX_OUT_OF_RANGE',
      `cannot insert at index ${op.atIndex}; document has ${doc.blocks.length} blocks`,
      { atIndex: op.atIndex, blockCount: doc.blocks.length },
    );
  }
  if (doc.blocks.some((existing) => existing.id === op.block.id)) {
    throw new OperationError(
      'INVALID_RANGE',
      `block id "${op.block.id}" already exists in the document`,
      { blockId: op.block.id },
    );
  }

  // Validated, not merely normalized. An InsertBlock arriving from a replayed
  // log or a remote client is untrusted input; without this, a block with
  // `level: 9` enters the document and only fails later at save time — the
  // wrong end of the pipeline to discover corruption.
  const block = deserializeBlock(op.block);
  return {
    doc: spliceBlocks(doc, op.atIndex, 0, [block]),
    inverse: [{ type: 'RemoveBlock', blockId: op.block.id }],
  };
}

function applyRemoveBlock(doc: ContributionDocument, op: RemoveBlockOp): ApplyResult {
  const index = findBlockIndex(doc, op.blockId);
  const block = doc.blocks[index] as Block;

  return {
    doc: spliceBlocks(doc, index, 1, []),
    inverse: [{ type: 'InsertBlock', block, atIndex: index }],
  };
}

// ---------------------------------------------------------------------------
// Marks
// ---------------------------------------------------------------------------

function applyAddMark(doc: ContributionDocument, op: AddMarkOp): ApplyResult {
  return applyMarkChange(doc, op.range.start, op.range.end, (marks) => withMark(marks, op.mark), {
    markType: op.mark.type,
    invertRun: (run, range) => {
      if (run.mark !== undefined && marksMatch(run.mark, op.mark)) return null;
      return run.mark === undefined
        ? { type: 'RemoveMark', range, markType: op.mark.type }
        : { type: 'AddMark', range, mark: run.mark };
    },
  });
}

function applyRemoveMark(doc: ContributionDocument, op: RemoveMarkOp): ApplyResult {
  return applyMarkChange(doc, op.range.start, op.range.end, (marks) => withoutMark(marks, op.markType), {
    markType: op.markType,
    invertRun: (run, range) =>
      run.mark === undefined ? null : { type: 'AddMark', range, mark: run.mark },
  });
}

function marksMatch(a: Mark, b: Mark): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'link' && b.type === 'link') return a.href === b.href;
  return true;
}

/**
 * Shared implementation for AddMark/RemoveMark.
 *
 * Walks each block the range touches, applies `transform` to the covered slice,
 * and asks `invertRun` what to emit for each maximal run of prior mark state.
 * Runs that were already in the target state produce no inverse — which is what
 * makes "bold an already-partly-bold selection" undo correctly.
 */
function applyMarkChange(
  doc: ContributionDocument,
  start: AddMarkOp['range']['start'],
  end: AddMarkOp['range']['end'],
  transform: (marks: readonly Mark[]) => Mark[],
  options: {
    markType: RemoveMarkOp['markType'];
    invertRun: (
      run: { from: number; to: number; mark: Mark | undefined },
      range: AddMarkOp['range'],
    ) => Operation | null;
  },
): ApplyResult {
  const range = resolveRange(doc, start, end);
  const inverse: Operation[] = [];
  let blocks: Block[] | null = null;

  for (let index = range.startIndex; index <= range.endIndex; index += 1) {
    const block = doc.blocks[index] as Block;
    if (!isTextBlock(block)) continue;

    const { from, to } = rangeWithinBlock(doc, range, index);
    if (to <= from) continue;

    for (const run of markRuns(block.spans, from, to, options.markType)) {
      const op = options.invertRun(run, {
        start: { blockId: block.id, offset: run.from },
        end: { blockId: block.id, offset: run.to },
      });
      if (op) inverse.push(op);
    }

    const spans = mapMarksInRange(block.spans, from, to, transform);
    blocks ??= [...doc.blocks];
    blocks[index] = withSpans(block, spans);
  }

  const doc2: ContributionDocument = {
    ...doc,
    blocks: blocks ?? doc.blocks,
    version: doc.version + 1,
  };
  return { doc: doc2, inverse };
}
