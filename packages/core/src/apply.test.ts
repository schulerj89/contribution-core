/**
 * Example-based tests for the specific semantics the properties cannot pin
 * down: which marks are inherited, what the error codes are, and what the
 * inverse actually looks like in the cases that motivated `inverse` being a
 * list rather than a single operation.
 */

import { describe, expect, it } from 'vitest';

import { apply, applyAll } from './apply.js';
import { OperationError } from './errors.js';
import { blockText, getTextBlock } from './blocks.js';
import { createDocument, createHeading, createMediaBlock, createParagraph } from './factory.js';
import type { ContributionDocument, Mark, Span } from './document.js';
import type { Operation } from './operations.js';
import { bid, did, mid, structurallyEqual } from './testing/support.js';

const BOLD: Mark = { type: 'bold' };
const LINK_A: Mark = { type: 'link', href: 'https://a.example' };
const LINK_B: Mark = { type: 'link', href: 'https://b.example' };

const spansOf = (doc: ContributionDocument, id: string): readonly Span[] =>
  getTextBlock(doc, bid(id)).spans;

/** "he" plain, "llo" bold. */
const mixedDoc = (): ContributionDocument =>
  createDocument(did('d'), [
    {
      id: bid('p1'),
      type: 'paragraph',
      spans: [
        { text: 'he', marks: [] },
        { text: 'llo', marks: [BOLD] },
      ],
    },
  ]);

describe('InsertText', () => {
  it('inherits marks from the insertion point', () => {
    const doc = mixedDoc();
    const next = apply(doc, {
      type: 'InsertText',
      blockId: bid('p1'),
      offset: 5,
      text: '!',
    }).doc;

    expect(spansOf(next, 'p1')).toEqual([
      { text: 'he', marks: [] },
      { text: 'llo!', marks: [BOLD] },
    ]);
  });

  it('resolves a span boundary to the preceding span, so typing continues the run', () => {
    const doc = mixedDoc();
    // Offset 2 is the boundary between plain "he" and bold "llo".
    const next = apply(doc, { type: 'InsertText', blockId: bid('p1'), offset: 2, text: 'X' }).doc;
    expect(spansOf(next, 'p1')).toEqual([
      { text: 'heX', marks: [] },
      { text: 'llo', marks: [BOLD] },
    ]);
  });

  it('uses explicit marks when given, overriding inheritance', () => {
    const doc = mixedDoc();
    const next = apply(doc, {
      type: 'InsertText',
      blockId: bid('p1'),
      offset: 5,
      text: 'x',
      marks: [],
    }).doc;
    expect(spansOf(next, 'p1')).toEqual([
      { text: 'he', marks: [] },
      { text: 'llo', marks: [BOLD] },
      { text: 'x', marks: [] },
    ]);
  });

  it('inserts into an empty block', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'))]);
    const next = apply(doc, { type: 'InsertText', blockId: bid('p1'), offset: 0, text: 'hi' }).doc;
    expect(blockText(next.blocks[0]!)).toBe('hi');
  });

  it('rejects an offset past the end of the block', () => {
    const doc = mixedDoc();
    expect(() =>
      apply(doc, { type: 'InsertText', blockId: bid('p1'), offset: 99, text: 'x' }),
    ).toThrowError(expect.objectContaining({ code: 'OFFSET_OUT_OF_RANGE' }));
  });

  it('rejects an unknown block', () => {
    const doc = mixedDoc();
    expect(() =>
      apply(doc, { type: 'InsertText', blockId: bid('nope'), offset: 0, text: 'x' }),
    ).toThrowError(expect.objectContaining({ code: 'UNKNOWN_BLOCK' }));
  });

  it('rejects text insertion into a media block', () => {
    const doc = createDocument(did('d'), [createMediaBlock(bid('m1'), mid('media-1'))]);
    expect(() =>
      apply(doc, { type: 'InsertText', blockId: bid('m1'), offset: 0, text: 'x' }),
    ).toThrowError(expect.objectContaining({ code: 'BLOCK_TYPE_MISMATCH' }));
  });
});

describe('DeleteText', () => {
  it('inverts to a single InsertText when the removed text has uniform marks', () => {
    const doc = mixedDoc();
    const { inverse } = apply(doc, {
      type: 'DeleteText',
      blockId: bid('p1'),
      offset: 0,
      length: 2,
    });
    expect(inverse).toEqual([
      { type: 'InsertText', blockId: bid('p1'), offset: 0, text: 'he', marks: [] },
    ]);
  });

  it('inverts to one InsertText PER MARK RUN when the removed text is mixed', () => {
    // The case that forced ApplyResult.inverse to be a list: one InsertText
    // carries one mark set and cannot restore "he" + bold "llo".
    const doc = mixedDoc();
    const { doc: next, inverse } = apply(doc, {
      type: 'DeleteText',
      blockId: bid('p1'),
      offset: 0,
      length: 5,
    });

    expect(blockText(next.blocks[0]!)).toBe('');
    expect(inverse).toEqual([
      { type: 'InsertText', blockId: bid('p1'), offset: 0, text: 'he', marks: [] },
      { type: 'InsertText', blockId: bid('p1'), offset: 2, text: 'llo', marks: [BOLD] },
    ]);
    expect(structurallyEqual(applyAll(next, inverse), doc)).toBe(true);
  });

  it('rejects a delete running past the end of the block', () => {
    const doc = mixedDoc();
    expect(() =>
      apply(doc, { type: 'DeleteText', blockId: bid('p1'), offset: 3, length: 99 }),
    ).toThrowError(expect.objectContaining({ code: 'OFFSET_OUT_OF_RANGE' }));
  });

  it('rejects a negative length rather than clamping it', () => {
    const doc = mixedDoc();
    expect(() =>
      apply(doc, { type: 'DeleteText', blockId: bid('p1'), offset: 0, length: -1 }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_RANGE' }));
  });
});

describe('SplitBlock / MergeBlock', () => {
  it('splits into two blocks of the same type and inverts by merging', () => {
    const doc = createDocument(did('d'), [createHeading(bid('h1'), 2, 'hello')]);
    const { doc: next, inverse } = apply(doc, {
      type: 'SplitBlock',
      blockId: bid('h1'),
      offset: 2,
      newBlockId: bid('h2'),
    });

    expect(next.blocks.map((b) => b.type)).toEqual(['heading', 'heading']);
    expect(blockText(next.blocks[0]!)).toBe('he');
    expect(blockText(next.blocks[1]!)).toBe('llo');
    expect(structurallyEqual(applyAll(next, inverse), doc)).toBe(true);
  });

  it('rejects reusing an existing block id for the new block', () => {
    const doc = createDocument(did('d'), [
      createParagraph(bid('p1'), 'a'),
      createParagraph(bid('p2'), 'b'),
    ]);
    expect(() =>
      apply(doc, { type: 'SplitBlock', blockId: bid('p1'), offset: 0, newBlockId: bid('p2') }),
    ).toThrowError(OperationError);
  });

  it('merging blocks of different types inverts with an extra SetBlockType', () => {
    // The second case that forced `inverse` to be a list: SplitBlock alone
    // would bring the absorbed block back as a paragraph.
    const doc = createDocument(did('d'), [
      createParagraph(bid('p1'), 'ab'),
      createHeading(bid('h1'), 3, 'cd'),
    ]);
    const { doc: next, inverse } = apply(doc, {
      type: 'MergeBlock',
      blockId: bid('h1'),
      intoBlockId: bid('p1'),
    });

    expect(next.blocks).toHaveLength(1);
    expect(blockText(next.blocks[0]!)).toBe('abcd');
    expect(inverse.map((op) => op.type)).toEqual(['SplitBlock', 'SetBlockType']);
    expect(structurallyEqual(applyAll(next, inverse), doc)).toBe(true);
  });

  it('rejects merging non-adjacent blocks', () => {
    const doc = createDocument(did('d'), [
      createParagraph(bid('p1'), 'a'),
      createParagraph(bid('p2'), 'b'),
      createParagraph(bid('p3'), 'c'),
    ]);
    expect(() =>
      apply(doc, { type: 'MergeBlock', blockId: bid('p3'), intoBlockId: bid('p1') }),
    ).toThrowError(expect.objectContaining({ code: 'NOT_ADJACENT' }));
  });
});

describe('AddMark / RemoveMark', () => {
  it('inverts only the sub-ranges that actually changed', () => {
    // "he" plain + "llo" bold; bolding the whole block must undo to bold only
    // on "llo" — not on everything.
    const doc = mixedDoc();
    const { doc: next, inverse } = apply(doc, {
      type: 'AddMark',
      range: { start: { blockId: bid('p1'), offset: 0 }, end: { blockId: bid('p1'), offset: 5 } },
      mark: BOLD,
    });

    expect(spansOf(next, 'p1')).toEqual([{ text: 'hello', marks: [BOLD] }]);
    expect(inverse).toEqual([
      {
        type: 'RemoveMark',
        range: { start: { blockId: bid('p1'), offset: 0 }, end: { blockId: bid('p1'), offset: 2 } },
        markType: 'bold',
      },
    ]);
    expect(structurallyEqual(applyAll(next, inverse), doc)).toBe(true);
  });

  it('replaces a link href and restores the previous one on undo', () => {
    const doc = createDocument(did('d'), [
      { id: bid('p1'), type: 'paragraph', spans: [{ text: 'link', marks: [LINK_A] }] },
    ]);
    const { doc: next, inverse } = apply(doc, {
      type: 'AddMark',
      range: { start: { blockId: bid('p1'), offset: 0 }, end: { blockId: bid('p1'), offset: 4 } },
      mark: LINK_B,
    });

    expect(spansOf(next, 'p1')).toEqual([{ text: 'link', marks: [LINK_B] }]);
    expect(inverse).toEqual([
      {
        type: 'AddMark',
        range: { start: { blockId: bid('p1'), offset: 0 }, end: { blockId: bid('p1'), offset: 4 } },
        mark: LINK_A,
      },
    ]);
    expect(structurallyEqual(applyAll(next, inverse), doc)).toBe(true);
  });

  it('applies across block boundaries and skips media blocks', () => {
    const doc = createDocument(did('d'), [
      createParagraph(bid('p1'), 'ab'),
      createMediaBlock(bid('m1'), mid('media-1')),
      createParagraph(bid('p2'), 'cd'),
    ]);
    const next = apply(doc, {
      type: 'AddMark',
      range: { start: { blockId: bid('p1'), offset: 1 }, end: { blockId: bid('p2'), offset: 1 } },
      mark: BOLD,
    }).doc;

    expect(spansOf(next, 'p1')).toEqual([
      { text: 'a', marks: [] },
      { text: 'b', marks: [BOLD] },
    ]);
    expect(next.blocks[1]).toEqual(doc.blocks[1]);
    expect(spansOf(next, 'p2')).toEqual([
      { text: 'c', marks: [BOLD] },
      { text: 'd', marks: [] },
    ]);
  });

  it('normalizes a backwards range instead of rejecting it', () => {
    const doc = mixedDoc();
    const forward = apply(doc, {
      type: 'AddMark',
      range: { start: { blockId: bid('p1'), offset: 0 }, end: { blockId: bid('p1'), offset: 3 } },
      mark: BOLD,
    }).doc;
    const backward = apply(doc, {
      type: 'AddMark',
      range: { start: { blockId: bid('p1'), offset: 3 }, end: { blockId: bid('p1'), offset: 0 } },
      mark: BOLD,
    }).doc;
    expect(forward).toEqual(backward);
  });

  it('merges spans that become identical after a mark is removed', () => {
    const doc = mixedDoc();
    const next = apply(doc, {
      type: 'RemoveMark',
      range: { start: { blockId: bid('p1'), offset: 0 }, end: { blockId: bid('p1'), offset: 5 } },
      markType: 'bold',
    }).doc;
    expect(spansOf(next, 'p1')).toEqual([{ text: 'hello', marks: [] }]);
  });
});

describe('InsertBlock / RemoveBlock', () => {
  it('removing a text block inverts to an InsertBlock carrying its content', () => {
    // The third case behind the op-set change: nothing in the Milestone 1
    // sketch could restore a deleted paragraph's text.
    const doc = createDocument(did('d'), [
      createParagraph(bid('p1'), 'keep'),
      createHeading(bid('h1'), 1, 'gone'),
    ]);
    const { doc: next, inverse } = apply(doc, { type: 'RemoveBlock', blockId: bid('h1') });

    expect(next.blocks).toHaveLength(1);
    expect(inverse).toEqual([
      { type: 'InsertBlock', block: doc.blocks[1], atIndex: 1 },
    ]);
    expect(structurallyEqual(applyAll(next, inverse), doc)).toBe(true);
  });

  it('attaching media is InsertBlock with a MediaBlock', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'text')]);
    const block = createMediaBlock(bid('m1'), mid('media-1'), { alt: 'a cat' });
    const { doc: next, inverse } = apply(doc, { type: 'InsertBlock', block, atIndex: 1 });

    expect(next.blocks[1]).toEqual(block);
    expect(inverse).toEqual([{ type: 'RemoveBlock', blockId: bid('m1') }]);
  });

  it('rejects an out-of-range index', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'a')]);
    expect(() =>
      apply(doc, { type: 'InsertBlock', block: createParagraph(bid('p2')), atIndex: 5 }),
    ).toThrowError(expect.objectContaining({ code: 'INDEX_OUT_OF_RANGE' }));
  });

  it('supports emptying the document and restoring it', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'only')]);
    const { doc: empty, inverse } = apply(doc, { type: 'RemoveBlock', blockId: bid('p1') });
    expect(empty.blocks).toEqual([]);
    expect(structurallyEqual(applyAll(empty, inverse), doc)).toBe(true);
  });
});

describe('no-op operations', () => {
  it('advance version but leave the document unchanged, with an empty inverse', () => {
    const doc = mixedDoc();
    // Snapshot the INPUT before calling apply. Comparing `result.doc` to `doc`
    // is not a real assertion here: the result shares block objects with the
    // input, so a mutating implementation would corrupt both and still compare
    // equal to itself.
    const before = JSON.stringify(doc);

    const ops: Operation[] = [
      { type: 'InsertText', blockId: bid('p1'), offset: 0, text: '' },
      { type: 'DeleteText', blockId: bid('p1'), offset: 0, length: 0 },
      {
        type: 'AddMark',
        range: { start: { blockId: bid('p1'), offset: 2 }, end: { blockId: bid('p1'), offset: 5 } },
        mark: BOLD,
      },
    ];

    for (const op of ops) {
      const result = apply(doc, op);
      expect(JSON.stringify(doc), `${op.type} mutated its input`).toBe(before);
      expect(structurallyEqual(result.doc, doc)).toBe(true);
      expect(result.doc.version).toBe(doc.version + 1);
      expect(result.inverse).toEqual([]);
    }
  });
});
