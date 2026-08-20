/**
 * The invariants from docs/DOCUMENT-MODEL.md, as executable properties.
 *
 * These are the tests that make the rest of the system credible: offline replay,
 * undo, and cross-platform conformance are all consequences of purity,
 * determinism, and invertibility holding for EVERY operation — not just the
 * ones someone thought to write an example for.
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import { apply, applyAll } from './apply.js';
import { deserialize, serialize } from './serialize.js';
import { emptyHistory, recordOperation, redo, undo } from './history.js';
import { normalizeSpans } from './spans.js';
import { isTextBlock } from './document.js';
import type { Operation } from './operations.js';
import type { ContributionDocument } from './document.js';
import {
  arbDocument,
  arbOperationFor,
  deepFreeze,
  structurallyEqual,
} from './testing/support.js';

/** doc + a valid operation for it. */
const arbDocAndOp = arbDocument.chain((doc) =>
  arbOperationFor(doc).map((op) => ({ doc, op }) as const),
);

/** doc + a valid operation sequence, each generated against the running doc. */
const arbDocAndOps = arbDocument.chain((doc) =>
  fc.integer({ min: 1, max: 6 }).chain((count) => {
    const build = (
      current: ContributionDocument,
      remaining: number,
      acc: Operation[],
    ): fc.Arbitrary<{ doc: ContributionDocument; ops: Operation[] }> => {
      if (remaining === 0) return fc.constant({ doc, ops: acc });
      return arbOperationFor(current).chain((op) => {
        const next = apply(current, op).doc;
        return build(next, remaining - 1, [...acc, op]);
      });
    };
    return build(doc, count, []);
  }),
);

describe('apply — purity', () => {
  it('never mutates the input document', () => {
    fc.assert(
      fc.property(arbDocAndOp, ({ doc, op }) => {
        // Two independent detectors, because each misses what the other catches.
        //
        // The freeze alone is not enough: `.not.toThrow(TypeError)` also passes
        // when apply throws an OperationError, and it cannot see a mutation on
        // a path the generator never reaches. The snapshot comparison catches
        // any observable change regardless of how it happened.
        const before = JSON.stringify(doc);
        deepFreeze(doc);
        deepFreeze(op);
        expect(() => apply(doc, op)).not.toThrow(TypeError);
        expect(JSON.stringify(doc)).toBe(before);
      }),
      { numRuns: 400 },
    );
  });

  it('is referentially transparent — equal inputs give deep-equal outputs', () => {
    fc.assert(
      fc.property(arbDocAndOp, ({ doc, op }) => {
        const first = apply(doc, op);
        const second = apply(doc, op);
        expect(first.doc).toEqual(second.doc);
        expect(first.inverse).toEqual(second.inverse);
      }),
      { numRuns: 300 },
    );
  });
});

describe('apply — invertibility', () => {
  it('the inverse list restores the exact prior document', () => {
    fc.assert(
      fc.property(arbDocAndOp, ({ doc, op }) => {
        const { doc: next, inverse } = apply(doc, op);
        const restored = applyAll(next, inverse);
        expect(structurallyEqual(restored, doc)).toBe(true);
      }),
      { numRuns: 600 },
    );
  });

  it('holds across a sequence, undoing one operation at a time', () => {
    fc.assert(
      fc.property(arbDocAndOps, ({ doc, ops }) => {
        const states: ContributionDocument[] = [doc];
        const inverses: (readonly Operation[])[] = [];

        let current = doc;
        for (const op of ops) {
          const result = apply(current, op);
          inverses.push(result.inverse);
          current = result.doc;
          states.push(current);
        }

        for (let i = ops.length - 1; i >= 0; i -= 1) {
          current = applyAll(current, inverses[i] as readonly Operation[]);
          expect(structurallyEqual(current, states[i] as ContributionDocument)).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe('apply — version', () => {
  it('increments by exactly 1 per operation', () => {
    fc.assert(
      fc.property(arbDocAndOp, ({ doc, op }) => {
        expect(apply(doc, op).doc.version).toBe(doc.version + 1);
      }),
      { numRuns: 300 },
    );
  });
});

describe('apply — determinism of replay', () => {
  it('folding the same log twice yields identical documents', () => {
    fc.assert(
      fc.property(arbDocAndOps, ({ doc, ops }) => {
        expect(applyAll(doc, ops)).toEqual(applyAll(doc, ops));
      }),
      { numRuns: 200 },
    );
  });

  it('replay survives a serialization round trip of the log', () => {
    fc.assert(
      fc.property(arbDocAndOps, ({ doc, ops }) => {
        const throughWire = JSON.parse(JSON.stringify(ops)) as Operation[];
        expect(applyAll(doc, throughWire)).toEqual(applyAll(doc, ops));
      }),
      { numRuns: 200 },
    );
  });
});

describe('apply — canonical form', () => {
  it('leaves every block normalized: no empty spans, no mergeable neighbours', () => {
    fc.assert(
      fc.property(arbDocAndOp, ({ doc, op }) => {
        for (const block of apply(doc, op).doc.blocks) {
          if (!isTextBlock(block)) continue;
          expect(block.spans).toEqual(normalizeSpans(block.spans));
          expect(block.spans.some((span) => span.text.length === 0)).toBe(false);
        }
      }),
      { numRuns: 400 },
    );
  });

  it('never produces duplicate block ids', () => {
    fc.assert(
      fc.property(arbDocAndOp, ({ doc, op }) => {
        const ids = apply(doc, op).doc.blocks.map((block) => block.id);
        expect(new Set(ids).size).toBe(ids.length);
      }),
      { numRuns: 300 },
    );
  });
});

describe('serialization', () => {
  it('deserialize(serialize(d)) is the identity', () => {
    fc.assert(
      fc.property(arbDocument, (doc) => {
        expect(deserialize(serialize(doc))).toEqual(doc);
      }),
      { numRuns: 300 },
    );
  });

  it('survives a round trip after arbitrary edits', () => {
    fc.assert(
      fc.property(arbDocAndOps, ({ doc, ops }) => {
        const edited = applyAll(doc, ops);
        expect(deserialize(serialize(edited))).toEqual(edited);
      }),
      { numRuns: 200 },
    );
  });
});

describe('history', () => {
  it('undo to depth k then redo to depth k returns to the same document', () => {
    fc.assert(
      fc.property(arbDocAndOps, ({ doc, ops }) => {
        let current = doc;
        let history = emptyHistory;

        // Timestamps spaced beyond COALESCE_WINDOW_MS so each op is its own
        // entry — coalescing boundaries are tested separately and exactly.
        ops.forEach((op, index) => {
          const result = apply(current, op);
          history = recordOperation(history, op, result.inverse, index * 1000);
          current = result.doc;
        });

        const afterEdits = current;
        const undone: ContributionDocument[] = [];

        let steps = 0;
        for (;;) {
          const result = undo(current, history);
          if (!result) break;
          undone.push(current);
          current = result.doc;
          history = result.history;
          steps += 1;
        }

        for (let i = 0; i < steps; i += 1) {
          const result = redo(current, history);
          expect(result).not.toBeNull();
          current = result!.doc;
          history = result!.history;
        }

        expect(structurallyEqual(current, afterEdits)).toBe(true);
      }),
      { numRuns: 150 },
    );
  });

  it('full undo returns to the original document', () => {
    fc.assert(
      fc.property(arbDocAndOps, ({ doc, ops }) => {
        let current = doc;
        let history = emptyHistory;

        ops.forEach((op, index) => {
          const result = apply(current, op);
          history = recordOperation(history, op, result.inverse, index * 1000);
          current = result.doc;
        });

        for (;;) {
          const result = undo(current, history);
          if (!result) break;
          current = result.doc;
          history = result.history;
        }

        expect(structurallyEqual(current, doc)).toBe(true);
      }),
      { numRuns: 150 },
    );
  });
});
