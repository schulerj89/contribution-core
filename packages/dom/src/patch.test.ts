// @vitest-environment jsdom
/**
 * The two invariants that define Milestone 3.
 *
 * P1 — patch(prev → next) produces DOM structurally identical to a full render
 *      of `next`. The dumb full renderer is the oracle, so the clever
 *      incremental path can never silently diverge from it.
 *
 * P2 — a block that is reference-equal across the edit is not touched at all:
 *      same element object, zero descendant mutations. This is the claim the
 *      entire latency thesis rests on, so it is asserted with a real
 *      MutationObserver rather than by reading the implementation.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';

import { apply } from '@contribution/core';
import type { ContributionDocument, Operation } from '@contribution/core';
import { mount, patch } from './patch.js';
import { arbDocument, arbOperationFor } from './testing/support.js';

let host: HTMLElement;

beforeEach(() => {
  document.body.innerHTML = '';
  host = document.createElement('div');
  document.body.appendChild(host);
});

/** Full render of `doc` into a detached element — the oracle. */
function oracle(doc: ContributionDocument): string {
  const reference = document.createElement('div');
  mount(reference, doc);
  return reference.innerHTML;
}

const arbDocAndOp = arbDocument.chain((doc) =>
  arbOperationFor(doc).map((op) => ({ doc, op }) as const),
);

describe('P1 — patch matches a full render', () => {
  it('holds for a single operation', () => {
    fc.assert(
      fc.property(arbDocAndOp, ({ doc, op }) => {
        const next = apply(doc, op).doc;
        mount(host, doc);
        patch(host, doc, next);
        expect(host.innerHTML).toBe(oracle(next));
      }),
      { numRuns: 400 },
    );
  });

  it('holds across a sequence of operations applied incrementally', () => {
    // Catches drift that only appears after repeated patching — an element
    // reused once too often, or stale state left behind by an earlier patch.
    fc.assert(
      fc.property(
        arbDocument.chain((doc) =>
          fc.array(fc.constant(null), { minLength: 1, maxLength: 6 }).chain(() =>
            fc.constant(doc),
          ),
        ),
        fc.integer({ min: 1, max: 6 }),
        (doc, steps) => {
          mount(host, doc);
          let current = doc;
          for (let i = 0; i < steps; i += 1) {
            const op = fc.sample(arbOperationFor(current), 1)[0] as Operation;
            const next = apply(current, op).doc;
            patch(host, current, next);
            expect(host.innerHTML).toBe(oracle(next));
            current = next;
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('holds when blocks are reordered rather than edited', () => {
    fc.assert(
      fc.property(arbDocument, (doc) => {
        if (doc.blocks.length < 2) return;
        const reversed: ContributionDocument = {
          ...doc,
          blocks: [...doc.blocks].reverse(),
          version: doc.version + 1,
        };
        mount(host, doc);
        patch(host, doc, reversed);
        expect(host.innerHTML).toBe(oracle(reversed));
      }),
      { numRuns: 200 },
    );
  });
});

describe('P2 — untouched blocks are not touched', () => {
  it('reference-equal blocks keep their element and receive zero mutations', () => {
    fc.assert(
      fc.property(arbDocAndOp, ({ doc, op }) => {
        const next = apply(doc, op).doc;
        mount(host, doc);

        const elementsBefore = new Map<string, Element>();
        for (const child of Array.from(host.children)) {
          elementsBefore.set(child.getAttribute('data-block-id') as string, child);
        }

        const mutations: MutationRecord[] = [];
        const observer = new MutationObserver((records) => mutations.push(...records));
        observer.observe(host, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
        });

        patch(host, doc, next);
        observer.takeRecords().forEach((record) => mutations.push(record));
        observer.disconnect();

        const sharedIds = next.blocks
          .filter((block) => doc.blocks.some((previous) => previous === block))
          .map((block) => block.id);

        for (const id of sharedIds) {
          const before = elementsBefore.get(id);
          const after = host.querySelector(`[data-block-id="${id}"]`);
          if (!before) continue;

          // Same object, not merely an equal one.
          expect(after, `block ${id} was replaced`).toBe(before);

          const touched = mutations.some(
            (record) =>
              record.target === before ||
              (record.target instanceof Node && before.contains(record.target)),
          );
          expect(touched, `block ${id} was mutated despite being unchanged`).toBe(false);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('typing one character touches exactly one block', () => {
    const doc = fc.sample(arbDocument.filter((d) => d.blocks.length >= 3), 1)[0]!;
    const target = doc.blocks.find((block) => block.type === 'paragraph');
    if (!target) return;

    mount(host, doc);
    const next = apply(doc, {
      type: 'InsertText',
      blockId: target.id,
      offset: 0,
      text: 'x',
    }).doc;

    const stats = patch(host, doc, next);
    expect(stats.blocksSkipped).toBe(doc.blocks.length - 1);
    expect(stats.blocksTextUpdated + stats.blocksRebuilt).toBe(1);
    expect(stats.blocksCreated).toBe(0);
    expect(stats.blocksRemoved).toBe(0);
  });

  it('does nothing at all when the document did not change', () => {
    const doc = fc.sample(arbDocument, 1)[0]!;
    mount(host, doc);
    const before = host.innerHTML;

    // A no-op operation advances `version` but shares the block array.
    const stats = patch(host, doc, { ...doc, version: doc.version + 1 });
    expect(stats).toEqual({
      blocksSkipped: doc.blocks.length,
      blocksTextUpdated: 0,
      blocksRebuilt: 0,
      blocksCreated: 0,
      blocksRemoved: 0,
      blocksMoved: 0,
    });
    expect(host.innerHTML).toBe(before);
  });

  it('preserves the caret text node when typing, so composition survives', () => {
    const doc = fc.sample(arbDocument.filter((d) => d.blocks[0]?.type === 'paragraph'), 1)[0]!;
    const first = doc.blocks[0]!;
    if (first.type !== 'paragraph' || first.spans.length === 0) return;

    mount(host, doc);
    const textNodeBefore = host.querySelector(`[data-block-id="${first.id}"]`)?.firstChild;

    const next = apply(doc, {
      type: 'InsertText',
      blockId: first.id,
      offset: 0,
      text: 'z',
      marks: first.spans[0]!.marks,
    }).doc;
    patch(host, doc, next);

    const textNodeAfter = host.querySelector(`[data-block-id="${first.id}"]`)?.firstChild;
    expect(textNodeAfter).toBe(textNodeBefore);
  });
});
