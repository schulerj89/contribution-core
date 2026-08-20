/**
 * Deserialization is a trust boundary: documents arrive from IndexedDB and from
 * the network, and a malformed one that gets accepted corrupts the op log
 * downstream. These tests are mostly about what it REFUSES.
 */

import { describe, expect, it } from 'vitest';

import {
  deserialize,
  deserializeFromString,
  deserializeOperation,
  serialize,
  serializeToString,
} from './serialize.js';
import { SchemaError } from './errors.js';
import { createDocument, createHeading, createMediaBlock, createParagraph } from './factory.js';
import { bid, did, mid } from './testing/support.js';

const sample = () =>
  createDocument(did('d'), [
    createHeading(bid('h1'), 2, 'Title'),
    createParagraph(bid('p1'), 'body', [{ type: 'bold' }]),
    createMediaBlock(bid('m1'), mid('media-1'), { alt: 'alt text' }),
  ]);

describe('round trip', () => {
  it('preserves the document exactly', () => {
    const doc = sample();
    expect(deserialize(serialize(doc))).toEqual(doc);
  });

  it('round-trips through a JSON string', () => {
    const doc = sample();
    expect(deserializeFromString(serializeToString(doc))).toEqual(doc);
  });

  it('omits absent optional fields rather than emitting null', () => {
    // An absent key and an explicit null are different documents on the wire,
    // and `exactOptionalPropertyTypes` makes that distinction real in the types.
    const doc = createDocument(did('d'), [createMediaBlock(bid('m1'), mid('media-1'))]);
    const json = serializeToString(doc);
    expect(json).not.toContain('alt');
    expect(json).not.toContain('null');
  });
});

describe('normalization on the way in', () => {
  it('canonicalizes spans from a hand-written or foreign-client document', () => {
    // Adjacent spans with equal marks, plus an empty span: legal-looking input
    // that must reach canonical form before anything compares it.
    const doc = deserialize({
      id: 'd',
      schemaVersion: 1,
      version: 0,
      blocks: [
        {
          id: 'p1',
          type: 'paragraph',
          spans: [
            { text: 'a', marks: [] },
            { text: '', marks: [] },
            { text: 'b', marks: [] },
          ],
        },
      ],
    });

    expect(doc.blocks[0]).toEqual({
      id: 'p1',
      type: 'paragraph',
      spans: [{ text: 'ab', marks: [] }],
    });
  });

  it('treats a missing marks array as no marks', () => {
    const doc = deserialize({
      id: 'd',
      schemaVersion: 1,
      version: 0,
      blocks: [{ id: 'p1', type: 'paragraph', spans: [{ text: 'a' }] }],
    });
    expect(doc.blocks[0]).toEqual({
      id: 'p1',
      type: 'paragraph',
      spans: [{ text: 'a', marks: [] }],
    });
  });
});

describe('rejection', () => {
  const base = { id: 'd', schemaVersion: 1, version: 0, blocks: [] };

  it('refuses an unsupported schema version instead of guessing', () => {
    expect(() => deserialize({ ...base, schemaVersion: 99 })).toThrowError(
      expect.objectContaining({ code: 'UNSUPPORTED_SCHEMA_VERSION' }),
    );
  });

  it('refuses a non-object document', () => {
    expect(() => deserialize(null)).toThrowError(SchemaError);
    expect(() => deserialize([])).toThrowError(SchemaError);
    expect(() => deserialize('a string')).toThrowError(SchemaError);
  });

  it('refuses a document whose blocks are not an array', () => {
    expect(() => deserialize({ ...base, blocks: {} })).toThrowError(
      expect.objectContaining({ code: 'MALFORMED_DOCUMENT' }),
    );
  });

  it('refuses an unknown block type', () => {
    expect(() =>
      deserialize({ ...base, blocks: [{ id: 'x', type: 'table', spans: [] }] }),
    ).toThrowError(expect.objectContaining({ code: 'MALFORMED_DOCUMENT' }));
  });

  it('refuses an unknown mark type', () => {
    expect(() =>
      deserialize({
        ...base,
        blocks: [
          { id: 'p1', type: 'paragraph', spans: [{ text: 'a', marks: [{ type: 'strike' }] }] },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'MALFORMED_DOCUMENT' }));
  });

  it('refuses a link mark with no href', () => {
    expect(() =>
      deserialize({
        ...base,
        blocks: [
          { id: 'p1', type: 'paragraph', spans: [{ text: 'a', marks: [{ type: 'link' }] }] },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'MALFORMED_DOCUMENT' }));
  });

  it('refuses an out-of-range heading level', () => {
    expect(() =>
      deserialize({ ...base, blocks: [{ id: 'h1', type: 'heading', level: 7, spans: [] }] }),
    ).toThrowError(expect.objectContaining({ code: 'MALFORMED_DOCUMENT' }));
  });

  it('refuses duplicate block ids', () => {
    // Duplicates would make findBlockIndex ambiguous and silently corrupt every
    // subsequent operation targeting that id.
    expect(() =>
      deserialize({
        ...base,
        blocks: [
          { id: 'p1', type: 'paragraph', spans: [] },
          { id: 'p1', type: 'paragraph', spans: [] },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'MALFORMED_DOCUMENT' }));
  });

  it('refuses invalid JSON with a typed error', () => {
    expect(() => deserializeFromString('{ not json')).toThrowError(
      expect.objectContaining({ code: 'MALFORMED_DOCUMENT' }),
    );
  });

  it('constrains version to a non-negative integer', () => {
    // version is the basis for sync conflict detection; a fractional or
    // negative version makes that arithmetic meaningless.
    for (const version of [-5, 1.5, Number.NaN]) {
      expect(() => deserialize({ ...base, version })).toThrowError(SchemaError);
    }
  });

  it('refuses empty identifiers', () => {
    expect(() => deserialize({ ...base, id: '' })).toThrowError(SchemaError);
    expect(() =>
      deserialize({ ...base, blocks: [{ id: '', type: 'paragraph', spans: [] }] }),
    ).toThrowError(SchemaError);
    expect(() =>
      deserialize({ ...base, blocks: [{ id: 'm1', type: 'media', mediaId: '' }] }),
    ).toThrowError(SchemaError);
  });

  it('refuses two marks of the same type on one span', () => {
    // normalizeMarks would silently keep the LAST — an arbitrary tie-break a
    // native client is equally likely to resolve as first-wins, producing two
    // clients that render different links for identical wire bytes.
    expect(() =>
      deserialize({
        ...base,
        blocks: [
          {
            id: 'p1',
            type: 'paragraph',
            spans: [
              {
                text: 'a',
                marks: [
                  { type: 'link', href: 'https://one.example' },
                  { type: 'link', href: 'https://two.example' },
                ],
              },
            ],
          },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'MALFORMED_DOCUMENT' }));
  });

  it('refuses link hrefs with a dangerous scheme', () => {
    const withHref = (href: string) => ({
      ...base,
      blocks: [
        { id: 'p1', type: 'paragraph', spans: [{ text: 'a', marks: [{ type: 'link', href }] }] },
      ],
    });

    for (const href of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<x>']) {
      expect(() => deserialize(withHref(href)), href).toThrowError(SchemaError);
    }
    // Relative and allowlisted-scheme hrefs stay valid.
    for (const href of ['https://ok.example', 'http://ok.example', 'mailto:a@b.example', '/relative']) {
      expect(() => deserialize(withHref(href)), href).not.toThrow();
    }
  });
});

describe('deserializeOperation', () => {
  it('accepts a well-formed operation and preserves optional marks', () => {
    expect(
      deserializeOperation({
        type: 'InsertText',
        blockId: 'p1',
        offset: 0,
        text: 'hi',
        marks: [{ type: 'bold' }],
      }),
    ).toEqual({
      type: 'InsertText',
      blockId: 'p1',
      offset: 0,
      text: 'hi',
      marks: [{ type: 'bold' }],
    });
  });

  it('keeps an omitted marks field absent rather than materializing it', () => {
    const op = deserializeOperation({ type: 'InsertText', blockId: 'p1', offset: 0, text: 'hi' });
    expect('marks' in op).toBe(false);
  });

  it('allows an empty text insert, which is a legal no-op', () => {
    expect(() =>
      deserializeOperation({ type: 'InsertText', blockId: 'p1', offset: 0, text: '' }),
    ).not.toThrow();
  });

  it('refuses a non-string text — the case that corrupted the document', () => {
    // `op.text.length` on a number is undefined, so the zero-length guard in
    // apply() does not fire and a span with numeric text enters the document.
    expect(() =>
      deserializeOperation({ type: 'InsertText', blockId: 'p1', offset: 0, text: 42 }),
    ).toThrowError(expect.objectContaining({ code: 'MALFORMED_OPERATION' }));
  });

  it('refuses a non-integer offset', () => {
    expect(() =>
      deserializeOperation({ type: 'InsertText', blockId: 'p1', offset: '3', text: 'a' }),
    ).toThrowError(SchemaError);
    expect(() =>
      deserializeOperation({ type: 'DeleteText', blockId: 'p1', offset: -1, length: 1 }),
    ).toThrowError(SchemaError);
  });

  it('refuses an unknown operation type', () => {
    expect(() => deserializeOperation({ type: 'Frobnicate' })).toThrowError(
      expect.objectContaining({ code: 'MALFORMED_OPERATION' }),
    );
  });

  it('requires a level on a heading SetBlockType and rejects out-of-range levels', () => {
    expect(() =>
      deserializeOperation({ type: 'SetBlockType', blockId: 'p1', blockType: 'heading' }),
    ).toThrowError(SchemaError);
    expect(() =>
      deserializeOperation({ type: 'SetBlockType', blockId: 'p1', blockType: 'heading', level: 7 }),
    ).toThrowError(SchemaError);
    expect(() =>
      deserializeOperation({ type: 'SetBlockType', blockId: 'p1', blockType: 'paragraph' }),
    ).not.toThrow();
  });

  it('validates nested ranges and marks', () => {
    expect(() =>
      deserializeOperation({
        type: 'AddMark',
        range: { start: { blockId: 'p1', offset: 0 }, end: { blockId: 'p1' } },
        mark: { type: 'bold' },
      }),
    ).toThrowError(SchemaError);
    expect(() =>
      deserializeOperation({
        type: 'RemoveMark',
        range: { start: { blockId: 'p1', offset: 0 }, end: { blockId: 'p1', offset: 1 } },
        markType: 'strike',
      }),
    ).toThrowError(expect.objectContaining({ code: 'MALFORMED_OPERATION' }));
  });

  it('validates the block payload of InsertBlock', () => {
    expect(() =>
      deserializeOperation({
        type: 'InsertBlock',
        atIndex: 0,
        block: { id: 'h1', type: 'heading', level: 9, spans: [] },
      }),
    ).toThrowError(SchemaError);
  });
});
