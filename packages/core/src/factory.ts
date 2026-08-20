/**
 * Document constructors.
 *
 * All ids are parameters. Core mints nothing — see ids.ts for why replay
 * determinism depends on it.
 */

import { SCHEMA_VERSION } from './document.js';
import type {
  Block,
  ContributionDocument,
  HeadingLevel,
  MediaBlock,
  Mark,
  ParagraphBlock,
  HeadingBlock,
  Span,
} from './document.js';
import type { BlockId, DocumentId, MediaId } from './ids.js';
import { normalizeBlock } from './blocks.js';
import { OperationError } from './errors.js';
import { normalizeSpans } from './spans.js';

/**
 * Blocks are normalized and checked for duplicate ids here, matching what
 * `deserialize` enforces.
 *
 * Without normalization a hand-built document breaks the documented
 * `deserialize(serialize(d)) ≡ d` property — `[{"a"},{"b"}]` round-trips to
 * `[{"ab"}]` — and duplicate ids make `findBlockIndex` silently resolve to the
 * first match, so every later operation targets the wrong block.
 */
export function createDocument(
  id: DocumentId,
  blocks: readonly Block[] = [],
): ContributionDocument {
  const seen = new Set<string>();
  for (const block of blocks) {
    if (seen.has(block.id)) {
      throw new OperationError('INVALID_RANGE', `duplicate block id "${block.id}"`, {
        blockId: block.id,
      });
    }
    seen.add(block.id);
  }
  return {
    id,
    schemaVersion: SCHEMA_VERSION,
    blocks: blocks.map(normalizeBlock),
    version: 0,
  };
}

/** A document with one empty paragraph — the state a fresh composer opens in. */
export function createEmptyDocument(id: DocumentId, firstBlockId: BlockId): ContributionDocument {
  return createDocument(id, [createParagraph(firstBlockId)]);
}

export function createParagraph(id: BlockId, text = '', marks: readonly Mark[] = []): ParagraphBlock {
  return { id, type: 'paragraph', spans: spansFor(text, marks) };
}

export function createHeading(
  id: BlockId,
  level: HeadingLevel,
  text = '',
  marks: readonly Mark[] = [],
): HeadingBlock {
  return { id, type: 'heading', level, spans: spansFor(text, marks) };
}

export function createMediaBlock(
  id: BlockId,
  mediaId: MediaId,
  options: { alt?: string; caption?: string } = {},
): MediaBlock {
  // Built with conditional spreads rather than `alt: options.alt`, because
  // `exactOptionalPropertyTypes` distinguishes an absent key from an explicit
  // `undefined` — and so does JSON, which is what the fixtures compare.
  return {
    id,
    type: 'media',
    mediaId,
    ...(options.alt !== undefined ? { alt: options.alt } : {}),
    ...(options.caption !== undefined ? { caption: options.caption } : {}),
  };
}

function spansFor(text: string, marks: readonly Mark[]): Span[] {
  return normalizeSpans(text.length === 0 ? [] : [{ text, marks }]);
}
