/**
 * The adapter is pure, so these run with no DOM at all.
 *
 * That is the point of extracting `InputIntent`: the decision logic is
 * platform-neutral and testable without a browser, and the same intents would
 * come from UIKit or an Android InputConnection.
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import { apply, applyAll, blockLength, createDocument, createMediaBlock, createParagraph, documentText } from '@contribution/core';
import type { ContributionDocument, Operation, Selection } from '@contribution/core';
import { nextGraphemeLength, previousGraphemeBoundary, toOperations } from './input-intent.js';
import type { IdSource } from './input-intent.js';
import { arbDocument, bid, did, mid } from './testing/support.js';

let counter = 0;
const ids: IdSource = { newBlockId: () => bid(`new-${(counter += 1)}`) };

const at = (blockId: string, offset: number): Selection => ({
  anchor: { blockId: bid(blockId), offset },
  focus: { blockId: bid(blockId), offset },
});

const between = (a: [string, number], b: [string, number]): Selection => ({
  anchor: { blockId: bid(a[0]), offset: a[1] },
  focus: { blockId: bid(b[0]), offset: b[1] },
});

const threeBlocks = (): ContributionDocument =>
  createDocument(did('d'), [
    createParagraph(bid('p1'), 'hello'),
    createParagraph(bid('p2'), 'middle'),
    createParagraph(bid('p3'), 'world'),
  ]);

describe('insertText', () => {
  it('inserts at a collapsed caret', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'ac')]);
    const ops = toOperations(doc, at('p1', 1), { kind: 'insertText', text: 'b' }, ids)!;
    expect(documentText(applyAll(doc, ops))).toBe('abc');
  });

  it('replaces a selection: delete then insert', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'hello')]);
    const ops = toOperations(doc, between(['p1', 1], ['p1', 4]), { kind: 'insertText', text: 'X' }, ids)!;
    expect(ops.map((op) => op.type)).toEqual(['DeleteText', 'InsertText']);
    expect(documentText(applyAll(doc, ops))).toBe('hXo');
  });

  it('replaces a selection spanning three blocks with one character', () => {
    // The case that made a single-operation adapter untenable.
    const doc = threeBlocks();
    const ops = toOperations(doc, between(['p1', 2], ['p3', 3]), { kind: 'insertText', text: 'X' }, ids)!;
    const next = applyAll(doc, ops);
    expect(next.blocks).toHaveLength(1);
    expect(documentText(next)).toBe('heXld');
  });
});

describe('insertParagraph', () => {
  it('splits at the caret', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'hello')]);
    const ops = toOperations(doc, at('p1', 2), { kind: 'insertParagraph' }, ids)!;
    const next = applyAll(doc, ops);
    expect(next.blocks).toHaveLength(2);
    expect(documentText(next)).toBe('he\nllo');
  });

  it('deletes the selection first', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'hello')]);
    const ops = toOperations(doc, between(['p1', 1], ['p1', 4]), { kind: 'insertParagraph' }, ids)!;
    expect(documentText(applyAll(doc, ops))).toBe('h\no');
  });
});

describe('deleteBackward', () => {
  it('removes the previous character', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'abc')]);
    const ops = toOperations(doc, at('p1', 3), { kind: 'deleteBackward' }, ids)!;
    expect(documentText(applyAll(doc, ops))).toBe('ab');
  });

  it('removes a whole emoji rather than half a surrogate pair', () => {
    // Core offsets are UTF-16 code units, so a naive backspace would delete one
    // unit and leave a lone surrogate. Grapheme awareness belongs here, in the
    // adapter — never in the model.
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'a😀')]);
    const ops = toOperations(doc, at('p1', 3), { kind: 'deleteBackward' }, ids)!;
    expect(ops).toEqual([{ type: 'DeleteText', blockId: 'p1', offset: 1, length: 2 }]);
    expect(documentText(applyAll(doc, ops))).toBe('a');
  });

  it('merges into the previous block at offset 0', () => {
    const doc = threeBlocks();
    const ops = toOperations(doc, at('p2', 0), { kind: 'deleteBackward' }, ids)!;
    expect(ops).toEqual([{ type: 'MergeBlock', blockId: 'p2', intoBlockId: 'p1' }]);
    expect(documentText(applyAll(doc, ops))).toBe('hellomiddle\nworld');
  });

  it('removes a preceding media block instead of merging into it', () => {
    const doc = createDocument(did('d'), [
      createMediaBlock(bid('m1'), mid('media-1')),
      createParagraph(bid('p1'), 'text'),
    ]);
    const ops = toOperations(doc, at('p1', 0), { kind: 'deleteBackward' }, ids)!;
    expect(ops).toEqual([{ type: 'RemoveBlock', blockId: 'm1' }]);
  });

  it('does nothing at the very start of the document', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'a')]);
    expect(toOperations(doc, at('p1', 0), { kind: 'deleteBackward' }, ids)).toEqual([]);
  });
});

describe('deleteForward', () => {
  it('removes the next grapheme', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), '😀a')]);
    const ops = toOperations(doc, at('p1', 0), { kind: 'deleteForward' }, ids)!;
    expect(ops).toEqual([{ type: 'DeleteText', blockId: 'p1', offset: 0, length: 2 }]);
    expect(documentText(applyAll(doc, ops))).toBe('a');
  });

  it('pulls the following block up at the end of a block', () => {
    const doc = threeBlocks();
    const ops = toOperations(doc, at('p1', 5), { kind: 'deleteForward' }, ids)!;
    expect(ops).toEqual([{ type: 'MergeBlock', blockId: 'p2', intoBlockId: 'p1' }]);
  });

  it('does nothing at the very end of the document', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'a')]);
    expect(toOperations(doc, at('p1', 1), { kind: 'deleteForward' }, ids)).toEqual([]);
  });
});

describe('toggleMark', () => {
  it('adds the mark when the selection is not fully marked', () => {
    const doc = createDocument(did('d'), [
      {
        id: bid('p1'),
        type: 'paragraph',
        spans: [
          { text: 'he', marks: [] },
          { text: 'llo', marks: [{ type: 'bold' }] },
        ],
      },
    ]);
    const ops = toOperations(doc, between(['p1', 0], ['p1', 5]), { kind: 'toggleMark', markType: 'bold' }, ids)!;
    expect(ops[0]!.type).toBe('AddMark');
  });

  it('removes the mark when the selection is entirely marked', () => {
    // Deciding per-character instead would un-bold half of a partly-bold
    // selection, which is not what a toggle means.
    const doc = createDocument(did('d'), [
      { id: bid('p1'), type: 'paragraph', spans: [{ text: 'hello', marks: [{ type: 'bold' }] }] },
    ]);
    const ops = toOperations(doc, between(['p1', 0], ['p1', 5]), { kind: 'toggleMark', markType: 'bold' }, ids)!;
    expect(ops[0]!.type).toBe('RemoveMark');
  });

  it('adds a link with an href and removes it without one', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'hello')]);
    const range = between(['p1', 0], ['p1', 5]);
    expect(
      toOperations(doc, range, { kind: 'toggleMark', markType: 'link', href: 'https://x.example' }, ids)![0]!
        .type,
    ).toBe('AddMark');
    expect(toOperations(doc, range, { kind: 'toggleMark', markType: 'link' }, ids)![0]!.type).toBe(
      'RemoveMark',
    );
  });
});

describe('grapheme boundaries', () => {
  it('handles surrogate pairs and combining sequences', () => {
    expect(previousGraphemeBoundary('a😀')).toBe(1);
    expect(previousGraphemeBoundary('ab')).toBe(1);
    expect(previousGraphemeBoundary('')).toBe(0);
    expect(nextGraphemeLength('😀a')).toBe(2);
    expect(nextGraphemeLength('ab')).toBe(1);
    expect(nextGraphemeLength('')).toBe(0);
  });
});

describe('P4 — every produced operation is valid', () => {
  it('never emits an operation that apply() rejects', () => {
    // The adapter's whole job is turning fuzzy browser input into operations
    // the model accepts. An invalid operation here would surface as a thrown
    // error mid-keystroke.
    const intents = [
      { kind: 'insertText', text: 'x' },
      { kind: 'insertParagraph' },
      { kind: 'deleteBackward' },
      { kind: 'deleteForward' },
      { kind: 'deleteSelection' },
      { kind: 'toggleMark', markType: 'bold' },
    ] as const;

    fc.assert(
      fc.property(
        arbDocument.filter((doc) => doc.blocks.length > 0),
        fc.integer({ min: 0, max: intents.length - 1 }),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 3 }),
        (doc, intentIndex, anchorPick, focusPick) => {
          const points = doc.blocks.flatMap((block) =>
            Array.from({ length: blockLength(block) + 1 }, (_, offset) => ({
              blockId: block.id,
              offset,
            })),
          );
          const selection: Selection = {
            anchor: points[anchorPick % points.length]!,
            focus: points[focusPick % points.length]!,
          };

          const ops = toOperations(doc, selection, intents[intentIndex]!, ids);
          if (ops === null) return;

          let current = doc;
          for (const op of ops as Operation[]) {
            current = apply(current, op).doc;
          }
        },
      ),
      { numRuns: 500 },
    );
  });
});
