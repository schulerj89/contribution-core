/**
 * Direct tests for exported span utilities and the document factories.
 *
 * These are public API — the input adapter and format plugins will call them —
 * so they need coverage independent of the paths `apply` happens to exercise.
 */

import { describe, expect, it } from 'vitest';

import { locateOffset, marksAtOffset, markRuns, sliceSpans, spansLength } from './spans.js';
import { createDocument, createParagraph } from './factory.js';
import { serialize, deserialize } from './serialize.js';
import type { Mark, Span } from './document.js';
import { bid, did } from './testing/support.js';

const BOLD: Mark = { type: 'bold' };
const spans: Span[] = [
  { text: 'ab', marks: [] },
  { text: 'cd', marks: [BOLD] },
];

describe('locateOffset', () => {
  it('resolves interior offsets within their span', () => {
    expect(locateOffset(spans, 1)).toEqual({ spanIndex: 0, spanOffset: 1 });
    expect(locateOffset(spans, 3)).toEqual({ spanIndex: 1, spanOffset: 1 });
  });

  it('resolves a span boundary to the preceding span', () => {
    expect(locateOffset(spans, 2)).toEqual({ spanIndex: 0, spanOffset: 2 });
  });

  it('resolves the end of the list to the last span', () => {
    expect(locateOffset(spans, 4)).toEqual({ spanIndex: 1, spanOffset: 2 });
  });

  it('resolves offset 0 of an empty list', () => {
    expect(locateOffset([], 0)).toEqual({ spanIndex: 0, spanOffset: 0 });
  });

  it('throws rather than returning a meaningless result for an invalid offset', () => {
    // It previously returned { spanIndex: spans.length, spanOffset: 0 } for a
    // past-the-end offset: two meaningless fields, no error, and a caller free
    // to act on them.
    for (const offset of [5, -1, 1.5]) {
      expect(() => locateOffset(spans, offset), String(offset)).toThrowError(
        expect.objectContaining({ code: 'OFFSET_OUT_OF_RANGE' }),
      );
    }
    expect(() => locateOffset([], 1)).toThrowError(
      expect.objectContaining({ code: 'OFFSET_OUT_OF_RANGE' }),
    );
  });
});

describe('marksAtOffset', () => {
  it('inherits from the preceding span at a boundary', () => {
    expect(marksAtOffset(spans, 2)).toEqual([]);
    expect(marksAtOffset(spans, 4)).toEqual([BOLD]);
  });

  it('resolves RIGHT at offset 0, where there is no preceding span', () => {
    // Deliberate asymmetry, pinned by a conformance fixture: typing at the
    // start of a bold paragraph continues bold. A native client would just as
    // plausibly return no marks here.
    expect(marksAtOffset([{ text: 'bold', marks: [BOLD] }], 0)).toEqual([BOLD]);
  });

  it('returns no marks for an empty span list', () => {
    expect(marksAtOffset([], 0)).toEqual([]);
  });
});

describe('sliceSpans', () => {
  it('slices text equivalently to String.slice', () => {
    const text = 'abcd';
    for (let start = 0; start <= 4; start += 1) {
      for (let end = start; end <= 4; end += 1) {
        const sliced = sliceSpans(spans, start, end)
          .map((span) => span.text)
          .join('');
        expect(sliced, `[${start},${end})`).toBe(text.slice(start, end));
      }
    }
  });

  it('returns nothing for an inverted or empty range', () => {
    expect(sliceSpans(spans, 3, 1)).toEqual([]);
    expect(sliceSpans(spans, 2, 2)).toEqual([]);
  });

  it('preserves marks on the sliced portion', () => {
    expect(sliceSpans(spans, 1, 3)).toEqual([
      { text: 'b', marks: [] },
      { text: 'c', marks: [BOLD] },
    ]);
  });
});

describe('markRuns', () => {
  it('tiles the requested range contiguously and maximally', () => {
    const runs = markRuns(spans, 0, 4, 'bold');
    expect(runs).toEqual([
      { from: 0, to: 2, mark: undefined },
      { from: 2, to: 4, mark: BOLD },
    ]);
    expect(runs[0]!.from).toBe(0);
    expect(runs[runs.length - 1]!.to).toBe(4);
  });

  it('merges adjacent spans that share the same mark state', () => {
    const split: Span[] = [
      { text: 'ab', marks: [BOLD] },
      { text: 'cd', marks: [BOLD] },
    ];
    expect(markRuns(split, 0, 4, 'bold')).toEqual([{ from: 0, to: 4, mark: BOLD }]);
  });

  it('distinguishes different hrefs of the same mark type', () => {
    const links: Span[] = [
      { text: 'ab', marks: [{ type: 'link', href: 'https://a.example' }] },
      { text: 'cd', marks: [{ type: 'link', href: 'https://b.example' }] },
    ];
    expect(markRuns(links, 0, 4, 'link')).toHaveLength(2);
  });
});

describe('createDocument', () => {
  it('normalizes blocks so hand-built documents survive a round trip', () => {
    // Previously blocks passed straight through, so a hand-built document
    // broke the documented deserialize(serialize(d)) ≡ d property.
    const doc = createDocument(did('d'), [
      {
        id: bid('p1'),
        type: 'paragraph',
        spans: [
          { text: 'a', marks: [] },
          { text: '', marks: [] },
          { text: 'b', marks: [] },
        ],
      },
    ]);

    expect(doc.blocks[0]).toEqual({
      id: 'p1',
      type: 'paragraph',
      spans: [{ text: 'ab', marks: [] }],
    });
    expect(deserialize(serialize(doc))).toEqual(doc);
  });

  it('rejects duplicate block ids, matching what deserialize enforces', () => {
    // Duplicates make findBlockIndex resolve to the first match, so every
    // later operation silently targets the wrong block.
    expect(() =>
      createDocument(did('d'), [createParagraph(bid('p1')), createParagraph(bid('p1'))]),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_RANGE' }));
  });

  it('accepts an empty document', () => {
    const doc = createDocument(did('d'));
    expect(doc.blocks).toEqual([]);
    expect(spansLength([])).toBe(0);
  });
});
