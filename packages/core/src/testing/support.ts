/**
 * Test-only helpers and fast-check generators. Excluded from the build.
 *
 * The generators here deliberately produce documents in CANONICAL form
 * (normalized spans), because `apply` normalizes its output. A generator that
 * emitted non-canonical documents would make "the inverse restores the prior
 * document" fail for reasons that have nothing to do with the inverse.
 */

import fc from 'fast-check';
import type {
  Block,
  ContributionDocument,
  HeadingLevel,
  Mark,
  Span,
  TextBlock,
} from '../document.js';
import { isTextBlock } from '../document.js';
import type { BlockId, DocumentId, MediaId } from '../ids.js';
import { asBlockId, asDocumentId, asMediaId } from '../ids.js';
import type { Operation } from '../operations.js';
import { blockLength } from '../blocks.js';
import { normalizeSpans } from '../spans.js';
import { SCHEMA_VERSION } from '../document.js';

export const bid = (value: string): BlockId => asBlockId(value);
export const did = (value: string): DocumentId => asDocumentId(value);
export const mid = (value: string): MediaId => asMediaId(value);

/** Structural equality that ignores `version`, which every apply() advances. */
export function structurallyEqual(a: ContributionDocument, b: ContributionDocument): boolean {
  return (
    JSON.stringify({ id: a.id, schemaVersion: a.schemaVersion, blocks: a.blocks }) ===
    JSON.stringify({ id: b.id, schemaVersion: b.schemaVersion, blocks: b.blocks })
  );
}

/** Recursive freeze — turns an accidental mutation inside apply() into a throw. */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

/** Includes a surrogate pair and a combining sequence: UTF-16 offsets are part
 *  of the contract, so the generators must exercise them. */
const CHARS = ['a', 'b', 'c', ' ', 'é', '\u{1F600}', '́'];

const arbText = (minLength = 1, maxLength = 8) =>
  fc
    .array(fc.constantFrom(...CHARS), { minLength, maxLength })
    .map((chars) => chars.join(''));

const arbMark: fc.Arbitrary<Mark> = fc.oneof(
  fc.constant<Mark>({ type: 'bold' }),
  fc.constant<Mark>({ type: 'italic' }),
  fc
    .constantFrom('https://a.example', 'https://b.example')
    .map<Mark>((href) => ({ type: 'link', href })),
);

const arbMarks = fc.uniqueArray(arbMark, { maxLength: 3, selector: (mark) => mark.type });

const arbSpan: fc.Arbitrary<Span> = fc.record({ text: arbText(), marks: arbMarks });

const arbSpans = fc.array(arbSpan, { minLength: 0, maxLength: 4 }).map(normalizeSpans);

function arbTextBlock(id: BlockId): fc.Arbitrary<TextBlock> {
  return fc.oneof(
    arbSpans.map<TextBlock>((spans) => ({ id, type: 'paragraph', spans })),
    fc
      .tuple(fc.constantFrom<HeadingLevel>(1, 2, 3), arbSpans)
      .map<TextBlock>(([level, spans]) => ({ id, type: 'heading', level, spans })),
  );
}

function arbBlock(id: BlockId): fc.Arbitrary<Block> {
  return fc.oneof(
    { weight: 5, arbitrary: arbTextBlock(id) },
    {
      weight: 1,
      arbitrary: fc.constant<Block>({ id, type: 'media', mediaId: mid(`media-${id}`) }),
    },
  );
}

/** `min: 0` so the empty document — reachable by deleting the last block — is
 *  also generated as a STARTING state, not only as an intermediate one. */
export const arbDocument: fc.Arbitrary<ContributionDocument> = fc
  .integer({ min: 0, max: 4 })
  .chain((count) =>
    fc.tuple(...Array.from({ length: count }, (_, i) => arbBlock(bid(`b${i}`)))),
  )
  .map((blocks) => ({
    id: did('doc'),
    schemaVersion: SCHEMA_VERSION,
    blocks,
    version: 0,
  }));

/**
 * An operation guaranteed valid for `doc`.
 *
 * Generating only-valid operations is the point: property tests assert what
 * apply() does with legal input. Illegal input is covered by explicit unit
 * tests asserting the specific OperationError code, which is a different claim.
 */
export function arbOperationFor(doc: ContributionDocument): fc.Arbitrary<Operation> {
  const textBlocks = doc.blocks.filter(isTextBlock);
  const options: fc.Arbitrary<Operation>[] = [];

  const freshId = fc
    .integer({ min: 0, max: 9999 })
    .map((n) => bid(`fresh-${n}`))
    .filter((id) => !doc.blocks.some((block) => block.id === id));

  if (textBlocks.length > 0) {
    const arbTextBlockRef = fc.constantFrom(...textBlocks);

    options.push(
      arbTextBlockRef.chain((block) =>
        fc
          .tuple(
            fc.integer({ min: 0, max: blockLength(block) }),
            // minLength 0: zero-length inserts are a real no-op path that
            // previously had no property coverage at all, which let a purity
            // bug hide there.
            arbText(0),
            // `undefined` exercises the mark-INHERITANCE path in apply(); a
            // generator that always supplies marks never reaches it.
            fc.option(arbMarks, { nil: undefined }),
          )
          .map<Operation>(([offset, text, marks]) => ({
            type: 'InsertText',
            blockId: block.id,
            offset,
            text,
            ...(marks !== undefined ? { marks } : {}),
          })),
      ),
    );

    options.push(
      arbTextBlockRef.chain((block) => {
        const length = blockLength(block);
        return fc.integer({ min: 0, max: length }).chain((offset) =>
          fc.integer({ min: 0, max: length - offset }).map<Operation>((take) => ({
            type: 'DeleteText',
            blockId: block.id,
            offset,
            length: take,
          })),
        );
      }),
    );

    options.push(
      arbTextBlockRef.chain((block) =>
        fc
          .tuple(fc.integer({ min: 0, max: blockLength(block) }), freshId)
          .map<Operation>(([offset, newBlockId]) => ({
            type: 'SplitBlock',
            blockId: block.id,
            offset,
            newBlockId,
          })),
      ),
    );

    options.push(
      arbTextBlockRef.chain((block) =>
        fc.oneof(
          fc.constant<Operation>({
            type: 'SetBlockType',
            blockId: block.id,
            blockType: 'paragraph',
          }),
          fc.constantFrom<HeadingLevel>(1, 2, 3).map<Operation>((level) => ({
            type: 'SetBlockType',
            blockId: block.id,
            blockType: 'heading',
            level,
          })),
        ),
      ),
    );

    options.push(arbRangeOp(doc, 'AddMark'));
    options.push(arbRangeOp(doc, 'RemoveMark'));
  }

  // MergeBlock needs an adjacent pair of text blocks.
  const mergePairs: { blockId: BlockId; intoBlockId: BlockId }[] = [];
  for (let i = 1; i < doc.blocks.length; i += 1) {
    const previous = doc.blocks[i - 1] as Block;
    const current = doc.blocks[i] as Block;
    if (isTextBlock(previous) && isTextBlock(current)) {
      mergePairs.push({ blockId: current.id, intoBlockId: previous.id });
    }
  }
  if (mergePairs.length > 0) {
    options.push(
      fc.constantFrom(...mergePairs).map<Operation>((pair) => ({ type: 'MergeBlock', ...pair })),
    );
  }

  options.push(
    fc
      .tuple(freshId, fc.integer({ min: 0, max: doc.blocks.length }), arbSpans)
      .map<Operation>(([id, atIndex, spans]) => ({
        type: 'InsertBlock',
        block: { id, type: 'paragraph', spans },
        atIndex,
      })),
  );

  // An empty document is a legal state — deleting the last block reaches it —
  // so RemoveBlock is only offered when there is something to remove. InsertBlock
  // is always valid, so `options` is never empty.
  if (doc.blocks.length > 0) {
    options.push(
      fc
        .constantFrom(...doc.blocks.map((block) => block.id))
        .map<Operation>((blockId) => ({ type: 'RemoveBlock', blockId })),
    );
  }

  return fc.oneof(...options);
}

function arbRangeOp(
  doc: ContributionDocument,
  kind: 'AddMark' | 'RemoveMark',
): fc.Arbitrary<Operation> {
  const points = doc.blocks.flatMap((block) =>
    Array.from({ length: blockLength(block) + 1 }, (_, offset) => ({
      blockId: block.id,
      offset,
    })),
  );
  // Only reached when the document has at least one text block, so every text
  // block contributes at least one point (offset 0).
  return fc
    .tuple(fc.constantFrom(...points), fc.constantFrom(...points), arbMark)
    .map<Operation>(([start, end, mark]) =>
      kind === 'AddMark'
        ? { type: 'AddMark', range: { start, end }, mark }
        : { type: 'RemoveMark', range: { start, end }, markType: mark.type },
    );
}
