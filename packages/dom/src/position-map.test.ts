// @vitest-environment jsdom
/**
 * P3 — every valid model position survives a DOM round trip.
 *
 * Off-by-one caret bugs are the most common way an editor feels broken while
 * every unit test still passes, so this is asserted over generated documents
 * rather than a handful of examples.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';

import { blockLength, isTextBlock } from '@contribution/core';
import type { ContributionDocument, Position } from '@contribution/core';
import { mount } from './patch.js';
import { fromDom, toDom, clampPosition } from './position-map.js';
import { arbDocument, bid } from './testing/support.js';
import { createDocument, createParagraph, createMediaBlock } from '@contribution/core';
import { did, mid } from './testing/support.js';

let host: HTMLElement;

beforeEach(() => {
  document.body.innerHTML = '';
  host = document.createElement('div');
  document.body.appendChild(host);
});

/** Every addressable position in a document. */
function allPositions(doc: ContributionDocument): Position[] {
  return doc.blocks.flatMap((block) =>
    Array.from({ length: blockLength(block) + 1 }, (_, offset) => ({
      blockId: block.id,
      offset,
    })),
  );
}

describe('P3 — position round trip', () => {
  it('fromDom(toDom(p)) === p for every valid position', () => {
    fc.assert(
      fc.property(arbDocument, (doc) => {
        mount(host, doc);
        for (const position of allPositions(doc)) {
          const point = toDom(host, position);
          expect(point, `no DOM point for ${position.blockId}:${position.offset}`).not.toBeNull();
          expect(fromDom(host, point!.node, point!.offset)).toEqual(position);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('maps offsets inside nested mark wrappers', () => {
    const doc = createDocument(did('d'), [
      {
        id: bid('p1'),
        type: 'paragraph',
        spans: [
          { text: 'plain', marks: [] },
          { text: 'bi', marks: [{ type: 'bold' }, { type: 'italic' }] },
        ],
      },
    ]);
    mount(host, doc);

    const point = toDom(host, { blockId: bid('p1'), offset: 6 });
    // Inside <strong><em>, not at the paragraph level.
    expect(point!.node.nodeType).toBe(3);
    expect(point!.node.parentElement?.tagName).toBe('EM');
    expect(fromDom(host, point!.node, point!.offset)).toEqual({ blockId: 'p1', offset: 6 });
  });

  it('resolves a span boundary to the END of the preceding node', () => {
    // Matches core's rule that boundary offsets resolve left. Landing at the
    // start of the next node would make the caret inherit the wrong marks.
    const doc = createDocument(did('d'), [
      {
        id: bid('p1'),
        type: 'paragraph',
        spans: [
          { text: 'ab', marks: [] },
          { text: 'cd', marks: [{ type: 'bold' }] },
        ],
      },
    ]);
    mount(host, doc);

    const point = toDom(host, { blockId: bid('p1'), offset: 2 })!;
    expect((point.node as Text).data).toBe('ab');
    expect(point.offset).toBe(2);
  });

  it('handles an empty block, which renders as <br>', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'))]);
    mount(host, doc);

    const point = toDom(host, { blockId: bid('p1'), offset: 0 })!;
    expect(point.node.nodeType).toBe(1);
    expect(fromDom(host, point.node, point.offset)).toEqual({ blockId: 'p1', offset: 0 });
  });

  it('handles a media block, which holds no text', () => {
    const doc = createDocument(did('d'), [createMediaBlock(bid('m1'), mid('media-1'))]);
    mount(host, doc);
    const point = toDom(host, { blockId: bid('m1'), offset: 0 })!;
    expect(fromDom(host, point.node, point.offset)).toEqual({ blockId: 'm1', offset: 0 });
  });

  it('returns null for a point outside the editable host', () => {
    mount(host, createDocument(did('d'), [createParagraph(bid('p1'), 'hi')]));
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    expect(fromDom(host, outside, 0)).toBeNull();
  });
});

describe('clampPosition', () => {
  it('pulls a stale offset back into a shrunken block', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'ab')]);
    expect(clampPosition(doc, { blockId: bid('p1'), offset: 99 })).toEqual({
      blockId: 'p1',
      offset: 2,
    });
  });

  it('returns null when the block is gone', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1'), 'ab')]);
    expect(clampPosition(doc, { blockId: bid('missing'), offset: 0 })).toBeNull();
  });
});

describe('rendered structure', () => {
  it('nests marks in a canonical order so the DOM is deterministic', () => {
    const doc = createDocument(did('d'), [
      {
        id: bid('p1'),
        type: 'paragraph',
        spans: [
          {
            text: 'x',
            marks: [
              { type: 'bold' },
              { type: 'italic' },
              { type: 'link', href: 'https://example.com' },
            ],
          },
        ],
      },
    ]);
    mount(host, doc);
    expect(host.innerHTML).toContain(
      '<strong><em><a href="https://example.com" rel="noopener noreferrer">x</a></em></strong>',
    );
  });

  it('marks media blocks non-editable so the caret cannot enter them', () => {
    const doc = createDocument(did('d'), [createMediaBlock(bid('m1'), mid('media-1'))]);
    mount(host, doc);
    const figure = host.querySelector('[data-block-id="m1"]');
    expect(figure?.getAttribute('contenteditable')).toBe('false');
    expect(doc.blocks[0] && isTextBlock(doc.blocks[0])).toBe(false);
  });
});
