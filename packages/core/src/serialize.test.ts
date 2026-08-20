/**
 * Deserialization is a trust boundary: documents arrive from IndexedDB and from
 * the network, and a malformed one that gets accepted corrupts the op log
 * downstream. These tests are mostly about what it REFUSES.
 */

import { describe, expect, it } from 'vitest';

import { deserialize, deserializeFromString, serialize, serializeToString } from './serialize.js';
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
});
