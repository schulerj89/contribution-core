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
import type {
  Block,
  ContributionDocument,
  DocumentRange,
  HeadingLevel,
  Mark,
  MarkType,
  Position,
  Span,
} from './document.js';
import type { Operation } from './operations.js';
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
    id: asNonEmptyString(source['id'], 'document.id') as DocumentId,
    schemaVersion,
    blocks,
    // A non-negative integer, not merely a finite number: `version` is the
    // basis for sync conflict detection, and a fractional or negative version
    // makes that arithmetic meaningless.
    version: asIndex(source['version'], 'document.version'),
  };
}

/** Exported so `apply` can validate an InsertBlock payload with the same rules. */
export function deserializeBlock(raw: unknown): Block {
  return parseBlock(raw, 'block');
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
// Operations
// ---------------------------------------------------------------------------

/**
 * Parse an untrusted operation.
 *
 * The operation log is exactly as untrusted as the document: `LoggedOperation`
 * exists so operations travel over the network and sit in IndexedDB. Before
 * this existed they were cast rather than parsed, so a log entry with
 * `text: 42` flowed into `apply` — `op.text.length` is `undefined`, the
 * zero-length guard does not fire, and a span with a numeric `text` lands in
 * the document.
 *
 * Call this at the sync and persistence boundaries, never per keystroke: a
 * locally-constructed operation is already typed.
 */
export function deserializeOperation(raw: unknown): Operation {
  const source = asRecord(raw, 'operation');
  const type = asString(source['type'], 'operation.type');

  switch (type) {
    case 'InsertText': {
      const marks = source['marks'];
      return {
        type,
        blockId: asNonEmptyString(source['blockId'], 'operation.blockId') as BlockId,
        offset: asIndex(source['offset'], 'operation.offset'),
        text: asOperationString(source['text'], 'operation.text'),
        ...(marks !== undefined ? { marks: parseMarks(marks, 'operation.marks') } : {}),
      };
    }

    case 'DeleteText':
      return {
        type,
        blockId: asNonEmptyString(source['blockId'], 'operation.blockId') as BlockId,
        offset: asIndex(source['offset'], 'operation.offset'),
        length: asIndex(source['length'], 'operation.length'),
      };

    case 'SplitBlock':
      return {
        type,
        blockId: asNonEmptyString(source['blockId'], 'operation.blockId') as BlockId,
        offset: asIndex(source['offset'], 'operation.offset'),
        newBlockId: asNonEmptyString(source['newBlockId'], 'operation.newBlockId') as BlockId,
      };

    case 'MergeBlock':
      return {
        type,
        blockId: asNonEmptyString(source['blockId'], 'operation.blockId') as BlockId,
        intoBlockId: asNonEmptyString(source['intoBlockId'], 'operation.intoBlockId') as BlockId,
      };

    case 'SetBlockType': {
      const blockId = asNonEmptyString(source['blockId'], 'operation.blockId') as BlockId;
      const blockType = asString(source['blockType'], 'operation.blockType');
      if (blockType === 'paragraph') return { type, blockId, blockType };
      if (blockType === 'heading') {
        return { type, blockId, blockType, level: parseHeadingLevel(source['level'], 'operation.level') };
      }
      throw new SchemaError(
        'MALFORMED_OPERATION',
        `operation.blockType "${blockType}" must be "paragraph" or "heading"`,
      );
    }

    case 'AddMark':
      return {
        type,
        range: parseRange(source['range'], 'operation.range'),
        mark: parseMark(source['mark'], 'operation.mark'),
      };

    case 'RemoveMark':
      return {
        type,
        range: parseRange(source['range'], 'operation.range'),
        markType: parseMarkType(source['markType'], 'operation.markType'),
      };

    case 'InsertBlock':
      return {
        type,
        block: parseBlock(source['block'], 'operation.block'),
        atIndex: asIndex(source['atIndex'], 'operation.atIndex'),
      };

    case 'RemoveBlock':
      return {
        type,
        blockId: asNonEmptyString(source['blockId'], 'operation.blockId') as BlockId,
      };

    default:
      throw new SchemaError('MALFORMED_OPERATION', `operation.type "${type}" is not a known operation`);
  }
}

function parseRange(raw: unknown, path: string): DocumentRange {
  const source = asRecord(raw, path);
  return {
    start: parsePosition(source['start'], `${path}.start`),
    end: parsePosition(source['end'], `${path}.end`),
  };
}

function parsePosition(raw: unknown, path: string): Position {
  const source = asRecord(raw, path);
  return {
    blockId: asNonEmptyString(source['blockId'], `${path}.blockId`) as BlockId,
    offset: asIndex(source['offset'], `${path}.offset`),
  };
}

function parseMarkType(raw: unknown, path: string): MarkType {
  const type = asString(raw, path);
  if (type === 'bold' || type === 'italic' || type === 'link') return type;
  throw new SchemaError('MALFORMED_OPERATION', `${path} "${type}" is not a known mark type`);
}

function parseHeadingLevel(raw: unknown, path: string): HeadingLevel {
  const level = asNumber(raw, path);
  if (level !== 1 && level !== 2 && level !== 3) {
    throw new SchemaError('MALFORMED_OPERATION', `${path} must be 1, 2, or 3`);
  }
  return level;
}

/** Strings inside operations may legitimately be empty (inserting ""). */
function asOperationString(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    throw new SchemaError('MALFORMED_OPERATION', `${path} must be a string`);
  }
  return value;
}

// ---------------------------------------------------------------------------

function parseBlock(raw: unknown, path: string): Block {
  const source = asRecord(raw, path);
  const id = asNonEmptyString(source['id'], `${path}.id`) as BlockId;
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
        mediaId: asNonEmptyString(source['mediaId'], `${path}.mediaId`) as MediaId,
        ...(alt !== undefined ? { alt: asString(alt, `${path}.alt`) } : {}),
        ...(caption !== undefined ? { caption: asString(caption, `${path}.caption`) } : {}),
      };
    }

    case 'poll': {
      const rawOptions = source['options'];
      if (!Array.isArray(rawOptions)) {
        throw new SchemaError('MALFORMED_DOCUMENT', `${path}.options must be an array`);
      }
      const duration = source['durationHours'];
      return {
        id,
        type: 'poll',
        question: asString(source['question'], `${path}.question`),
        options: rawOptions.map((option, index) =>
          asString(option, `${path}.options[${index}]`),
        ),
        ...(duration !== undefined
          ? { durationHours: asNumber(duration, `${path}.durationHours`) }
          : {}),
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
  const marks = raw.map((mark, index) => parseMark(mark, `${path}[${index}]`));

  // Marks are keyed by type, so two of the same type on one span is ambiguous.
  // `normalizeMarks` would silently keep the LAST — an arbitrary rule a native
  // client is equally likely to resolve as first-wins, producing two clients
  // that render different links for identical wire bytes. Reject instead of
  // inventing a tie-break.
  const seen = new Set<string>();
  for (const mark of marks) {
    if (seen.has(mark.type)) {
      throw new SchemaError(
        'MALFORMED_DOCUMENT',
        `${path} has more than one "${mark.type}" mark; a span may carry at most one mark per type`,
      );
    }
    seen.add(mark.type);
  }
  return marks;
}

/**
 * Schemes permitted for link marks.
 *
 * Validated in core rather than left to each renderer: `javascript:` and
 * `data:` hrefs are an XSS vector, and "which links are valid" is a document
 * semantics question that must answer identically on Web, iOS, and Android.
 * A renderer-level fix would have to be reimplemented — correctly — three times.
 */
const ALLOWED_LINK_SCHEMES = ['http:', 'https:', 'mailto:'];

function parseMark(raw: unknown, path: string): Mark {
  const source = asRecord(raw, path);
  const type = asString(source['type'], `${path}.type`);
  switch (type) {
    case 'bold':
      return { type: 'bold' };
    case 'italic':
      return { type: 'italic' };
    case 'link': {
      const href = asNonEmptyString(source['href'], `${path}.href`);
      const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*:)/.exec(href)?.[1]?.toLowerCase();
      if (scheme !== undefined && !ALLOWED_LINK_SCHEMES.includes(scheme)) {
        throw new SchemaError(
          'MALFORMED_DOCUMENT',
          `${path}.href uses scheme "${scheme}"; allowed: ${ALLOWED_LINK_SCHEMES.join(', ')}`,
        );
      }
      return { type: 'link', href };
    }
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

function asNonEmptyString(value: unknown, path: string): string {
  const text = asString(value, path);
  if (text.length === 0) {
    throw new SchemaError('MALFORMED_DOCUMENT', `${path} must not be empty`);
  }
  return text;
}

/** A non-negative integer: offsets, lengths, indices, and document versions. */
function asIndex(value: unknown, path: string): number {
  const numeric = asNumber(value, path);
  if (!Number.isInteger(numeric) || numeric < 0) {
    throw new SchemaError('MALFORMED_DOCUMENT', `${path} must be a non-negative integer`);
  }
  return numeric;
}
