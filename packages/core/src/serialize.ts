/**
 * Wire format.
 *
 * The in-memory document is already plain JSON-safe data, so serialization is
 * near-identity. Deserialization is where the work is: it VALIDATES, because a
 * document arriving from IndexedDB or the network is untrusted input, and a
 * malformed one that gets accepted corrupts the op log downstream.
 *
 * `deserialize(serialize(d)) ≡ d` is a property test, not an assumption.
 */

import { SCHEMA_VERSION } from './document.js';
import type { Block, ContributionDocument, HeadingLevel, Mark, Span } from './document.js';
import type { BlockId, DocumentId, MediaId } from './ids.js';
import { SchemaError } from './errors.js';
import { normalizeSpans } from './spans.js';

export function serialize(doc: ContributionDocument): unknown {
  return JSON.parse(JSON.stringify(doc)) as unknown;
}

export function serializeToString(doc: ContributionDocument): string {
  return JSON.stringify(doc);
}

export function deserialize(raw: unknown): ContributionDocument {
  const source = asRecord(raw, 'document');

  const schemaVersion = asNumber(source['schemaVersion'], 'document.schemaVersion');
  if (schemaVersion !== SCHEMA_VERSION) {
    // No silent upgrade path: reading a v2 document with v1 semantics would
    // produce a document that looks fine and is subtly wrong.
    throw new SchemaError(
      'UNSUPPORTED_SCHEMA_VERSION',
      `document schemaVersion ${schemaVersion} is not supported (expected ${SCHEMA_VERSION})`,
    );
  }

  const rawBlocks = source['blocks'];
  if (!Array.isArray(rawBlocks)) {
    throw new SchemaError('MALFORMED_DOCUMENT', 'document.blocks must be an array');
  }

  const seen = new Set<string>();
  const blocks = rawBlocks.map((block, index) => {
    const parsed = parseBlock(block, `blocks[${index}]`);
    if (seen.has(parsed.id)) {
      throw new SchemaError('MALFORMED_DOCUMENT', `duplicate block id "${parsed.id}"`);
    }
    seen.add(parsed.id);
    return parsed;
  });

  return {
    id: asString(source['id'], 'document.id') as DocumentId,
    schemaVersion,
    blocks,
    version: asNumber(source['version'], 'document.version'),
  };
}

export function deserializeFromString(json: string): ContributionDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (cause) {
    throw new SchemaError('MALFORMED_DOCUMENT', `document is not valid JSON: ${String(cause)}`);
  }
  return deserialize(parsed);
}

// ---------------------------------------------------------------------------

function parseBlock(raw: unknown, path: string): Block {
  const source = asRecord(raw, path);
  const id = asString(source['id'], `${path}.id`) as BlockId;
  const type = asString(source['type'], `${path}.type`);

  switch (type) {
    case 'paragraph':
      return { id, type: 'paragraph', spans: parseSpans(source['spans'], `${path}.spans`) };

    case 'heading': {
      const level = asNumber(source['level'], `${path}.level`);
      if (level !== 1 && level !== 2 && level !== 3) {
        throw new SchemaError('MALFORMED_DOCUMENT', `${path}.level must be 1, 2, or 3`);
      }
      return {
        id,
        type: 'heading',
        level: level as HeadingLevel,
        spans: parseSpans(source['spans'], `${path}.spans`),
      };
    }

    case 'media': {
      const alt = source['alt'];
      const caption = source['caption'];
      return {
        id,
        type: 'media',
        mediaId: asString(source['mediaId'], `${path}.mediaId`) as MediaId,
        ...(alt !== undefined ? { alt: asString(alt, `${path}.alt`) } : {}),
        ...(caption !== undefined ? { caption: asString(caption, `${path}.caption`) } : {}),
      };
    }

    default:
      throw new SchemaError('MALFORMED_DOCUMENT', `${path}.type "${type}" is not a known block type`);
  }
}

function parseSpans(raw: unknown, path: string): Span[] {
  if (!Array.isArray(raw)) {
    throw new SchemaError('MALFORMED_DOCUMENT', `${path} must be an array`);
  }
  // Normalized on the way in so a hand-written or foreign-client document
  // reaches canonical form before anything compares it.
  return normalizeSpans(
    raw.map((span, index) => {
      const source = asRecord(span, `${path}[${index}]`);
      return {
        text: asString(source['text'], `${path}[${index}].text`),
        marks: parseMarks(source['marks'], `${path}[${index}].marks`),
      };
    }),
  );
}

function parseMarks(raw: unknown, path: string): Mark[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new SchemaError('MALFORMED_DOCUMENT', `${path} must be an array`);
  }
  return raw.map((mark, index) => parseMark(mark, `${path}[${index}]`));
}

function parseMark(raw: unknown, path: string): Mark {
  const source = asRecord(raw, path);
  const type = asString(source['type'], `${path}.type`);
  switch (type) {
    case 'bold':
      return { type: 'bold' };
    case 'italic':
      return { type: 'italic' };
    case 'link':
      return { type: 'link', href: asString(source['href'], `${path}.href`) };
    default:
      throw new SchemaError('MALFORMED_DOCUMENT', `${path}.type "${type}" is not a known mark`);
  }
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SchemaError('MALFORMED_DOCUMENT', `${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    throw new SchemaError('MALFORMED_DOCUMENT', `${path} must be a string`);
  }
  return value;
}

function asNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new SchemaError('MALFORMED_DOCUMENT', `${path} must be a finite number`);
  }
  return value;
}
