/**
 * Coalescing is the rule users feel most directly — undo should remove a word,
 * not a letter — and it is part of the cross-platform contract, so the boundary
 * cases are pinned down exactly rather than approximately.
 *
 * Timestamps are parameters (core owns no clock), so these tests need no fake
 * timers and no sleeping.
 */

import { describe, expect, it } from 'vitest';

import { apply } from './apply.js';
import { blockText, documentText } from './blocks.js';
import { createDocument, createParagraph } from './factory.js';
import {
  COALESCE_WINDOW_MS,
  MAX_COALESCED_OPS,
  MAX_UNDO_ENTRIES,
  canRedo,
  canUndo,
  commitPending,
  decideCoalesce,
  emptyHistory,
  recordOperation,
  redo,
  undo,
  undoEntryCount,
} from './history.js';
import type { HistoryState } from './history.js';
import type { ContributionDocument } from './document.js';
import type { Operation } from './operations.js';
import { bid, did, structurallyEqual } from './testing/support.js';

const startDoc = () => createDocument(did('d'), [createParagraph(bid('p1'))]);

/**
 * A stand-in inverse for tests that only exercise `decideCoalesce`.
 *
 * Its contents are irrelevant to those assertions, but it must be NON-EMPTY:
 * `recordOperation` deliberately ignores operations with an empty inverse,
 * since those changed nothing (see the no-op guard tests below).
 */
const SOME_INVERSE: Operation[] = [
  { type: 'DeleteText', blockId: bid('p1'), offset: 0, length: 1 },
];

/** Types `text` one character at a time, `gap` ms apart. */
function type(
  doc: ContributionDocument,
  history: HistoryState,
  text: string,
  gap: number,
  startTime = 0,
  startOffset = 0,
): { doc: ContributionDocument; history: HistoryState } {
  let current = doc;
  let state = history;
  [...text].forEach((char, index) => {
    const op: Operation = {
      type: 'InsertText',
      blockId: bid('p1'),
      offset: startOffset + index,
      text: char,
    };
    const result = apply(current, op);
    state = recordOperation(state, op, result.inverse, startTime + index * gap);
    current = result.doc;
  });
  return { doc: current, history: state };
}

describe('coalescing', () => {
  it('merges adjacent inserts typed within the window into one undo entry', () => {
    const { history } = type(startDoc(), emptyHistory, 'hello', 50);
    expect(undoEntryCount(history)).toBe(1);
  });

  it('starts a new entry once the window expires', () => {
    const first = type(startDoc(), emptyHistory, 'ab', 50);
    const second = type(
      first.doc,
      first.history,
      'cd',
      50,
      COALESCE_WINDOW_MS + 100,
      2,
    );
    expect(undoEntryCount(second.history)).toBe(2);
  });

  it('treats the window as inclusive at exactly COALESCE_WINDOW_MS', () => {
    const op: Operation = { type: 'InsertText', blockId: bid('p1'), offset: 0, text: 'a' };
    const state = recordOperation(emptyHistory, op, SOME_INVERSE, 0);

    const atBoundary: Operation = {
      type: 'InsertText',
      blockId: bid('p1'),
      offset: 1,
      text: 'b',
    };
    expect(decideCoalesce(state, atBoundary, COALESCE_WINDOW_MS)).toEqual({
      merge: true,
      reason: 'merged',
    });
    expect(decideCoalesce(state, atBoundary, COALESCE_WINDOW_MS + 1)).toEqual({
      merge: false,
      reason: 'window-expired',
    });
  });

  it('does not merge across blocks', () => {
    const doc = createDocument(did('d'), [createParagraph(bid('p1')), createParagraph(bid('p2'))]);
    const a: Operation = { type: 'InsertText', blockId: bid('p1'), offset: 0, text: 'a' };
    const b: Operation = { type: 'InsertText', blockId: bid('p2'), offset: 0, text: 'b' };

    let state = recordOperation(emptyHistory, a, apply(doc, a).inverse, 0);
    expect(decideCoalesce(state, b, 10)).toEqual({ merge: false, reason: 'different-block' });
    state = recordOperation(state, b, SOME_INVERSE, 10);
    expect(undoEntryCount(state)).toBe(2);
  });

  it('does not merge an insert with a delete', () => {
    const op: Operation = { type: 'InsertText', blockId: bid('p1'), offset: 0, text: 'a' };
    const state = recordOperation(emptyHistory, op, SOME_INVERSE, 0);
    const del: Operation = { type: 'DeleteText', blockId: bid('p1'), offset: 0, length: 1 };
    expect(decideCoalesce(state, del, 10)).toEqual({ merge: false, reason: 'different-kind' });
  });

  it('does not merge non-adjacent inserts', () => {
    const op: Operation = { type: 'InsertText', blockId: bid('p1'), offset: 0, text: 'ab' };
    const state = recordOperation(emptyHistory, op, SOME_INVERSE, 0);
    const jumped: Operation = { type: 'InsertText', blockId: bid('p1'), offset: 7, text: 'c' };
    expect(decideCoalesce(state, jumped, 10)).toEqual({ merge: false, reason: 'not-adjacent' });
  });

  it('merges backspaces, which walk backwards', () => {
    const first: Operation = { type: 'DeleteText', blockId: bid('p1'), offset: 4, length: 1 };
    const state = recordOperation(emptyHistory, first, SOME_INVERSE, 0);
    const second: Operation = { type: 'DeleteText', blockId: bid('p1'), offset: 3, length: 1 };
    expect(decideCoalesce(state, second, 10)).toEqual({ merge: true, reason: 'merged' });
  });

  it('merges forward-deletes, which repeat at one offset', () => {
    const first: Operation = { type: 'DeleteText', blockId: bid('p1'), offset: 2, length: 1 };
    const state = recordOperation(emptyHistory, first, SOME_INVERSE, 0);
    const second: Operation = { type: 'DeleteText', blockId: bid('p1'), offset: 2, length: 1 };
    expect(decideCoalesce(state, second, 10)).toEqual({ merge: true, reason: 'merged' });
  });

  it('never merges structural operations', () => {
    const op: Operation = { type: 'InsertText', blockId: bid('p1'), offset: 0, text: 'a' };
    const state = recordOperation(emptyHistory, op, SOME_INVERSE, 0);
    const split: Operation = {
      type: 'SplitBlock',
      blockId: bid('p1'),
      offset: 1,
      newBlockId: bid('p2'),
    };
    expect(decideCoalesce(state, split, 10)).toEqual({ merge: false, reason: 'not-coalescable' });
  });

  it('closes the pending entry on an explicit boundary', () => {
    const { history } = type(startDoc(), emptyHistory, 'ab', 10);
    const committed = commitPending(history);
    expect(committed.pending).toBeNull();
    expect(undoEntryCount(committed)).toBe(1);

    const op: Operation = { type: 'InsertText', blockId: bid('p1'), offset: 2, text: 'c' };
    expect(decideCoalesce(committed, op, 20)).toEqual({ merge: false, reason: 'no-pending' });
  });
});

describe('bounded growth', () => {
  // Both bounds exist because of measured, unbounded growth INSIDE the input
  // task: merging rebuilds the entry's arrays, so an uncapped entry made every
  // subsequent keystroke in a burst more expensive than the last (0.0075 →
  // 0.0278 ms/keystroke over 8000 characters) and held 16,000 operations.

  it('stops coalescing once an entry is full', () => {
    let doc = startDoc();
    let history = emptyHistory;
    for (let i = 0; i < MAX_COALESCED_OPS + 50; i += 1) {
      const op: Operation = { type: 'InsertText', blockId: bid('p1'), offset: i, text: 'x' };
      const result = apply(doc, op);
      // Same tight timestamps: the sliding window never expires, so the cap is
      // the ONLY thing that can close the entry.
      history = recordOperation(history, op, result.inverse, i * 10);
      doc = result.doc;
    }

    expect(history.pending!.operations.length).toBeLessThanOrEqual(MAX_COALESCED_OPS);
    expect(history.undoStack.length, 'the entry never closed').toBeGreaterThan(0);
    expect(undoEntryCount(history)).toBe(2);
  });

  it('reports entry-full as the reason, distinct from the window expiring', () => {
    let history = emptyHistory;
    for (let i = 0; i < MAX_COALESCED_OPS; i += 1) {
      const op: Operation = { type: 'InsertText', blockId: bid('p1'), offset: i, text: 'x' };
      history = recordOperation(history, op, SOME_INVERSE, i);
    }
    const next: Operation = {
      type: 'InsertText',
      blockId: bid('p1'),
      offset: MAX_COALESCED_OPS,
      text: 'x',
    };
    expect(decideCoalesce(history, next, MAX_COALESCED_OPS)).toEqual({
      merge: false,
      reason: 'entry-full',
    });
  });

  it('caps the undo stack, dropping the oldest entries', () => {
    let history = emptyHistory;
    // Each operation is its own entry: timestamps far apart.
    for (let i = 0; i < MAX_UNDO_ENTRIES + 40; i += 1) {
      const op: Operation = { type: 'InsertText', blockId: bid('p1'), offset: 0, text: 'x' };
      history = recordOperation(history, op, SOME_INVERSE, i * 10_000);
    }
    expect(history.undoStack.length).toBeLessThanOrEqual(MAX_UNDO_ENTRIES);
    expect(undoEntryCount(history)).toBeLessThanOrEqual(MAX_UNDO_ENTRIES + 1);
  });

  it('a full entry still undoes correctly', () => {
    // Bounding must not break the guarantee it is bounding.
    let doc = startDoc();
    const before = documentText(doc);
    let history = emptyHistory;
    for (let i = 0; i < MAX_COALESCED_OPS + 10; i += 1) {
      const op: Operation = { type: 'InsertText', blockId: bid('p1'), offset: i, text: 'y' };
      const result = apply(doc, op);
      history = recordOperation(history, op, result.inverse, i * 10);
      doc = result.doc;
    }

    let current = doc;
    let state = history;
    for (;;) {
      const undone = undo(current, state);
      if (!undone) break;
      current = undone.doc;
      state = undone.history;
    }
    expect(documentText(current)).toBe(before);
  });
});

describe('no-op guard', () => {
  // Regression: an operation that changes nothing used to clear the redo stack
  // and open an undo entry that replayed zero operations. Clicking Bold on an
  // already-bold selection is an ordinary interaction, so this was reachable
  // in normal use.

  it('an operation with an empty inverse is not recorded at all', () => {
    const typed = type(startDoc(), emptyHistory, 'hi', 10);
    const noop: Operation = { type: 'InsertText', blockId: bid('p1'), offset: 0, text: '' };
    expect(recordOperation(typed.history, noop, [], 999)).toBe(typed.history);
  });

  it('does not destroy a live redo branch', () => {
    const typed = type(startDoc(), emptyHistory, 'hi', 10);
    const undone = undo(typed.doc, typed.history)!;
    expect(canRedo(undone.history)).toBe(true);

    // Bold a selection that is already bold: apply succeeds, inverse is empty.
    const doc = createDocument(did('d'), [
      { id: bid('p1'), type: 'paragraph', spans: [{ text: 'ab', marks: [{ type: 'bold' }] }] },
    ]);
    const alreadyBold: Operation = {
      type: 'AddMark',
      range: { start: { blockId: bid('p1'), offset: 0 }, end: { blockId: bid('p1'), offset: 2 } },
      mark: { type: 'bold' },
    };
    expect(apply(doc, alreadyBold).inverse).toEqual([]);

    const after = recordOperation(undone.history, alreadyBold, [], 999);
    expect(canRedo(after)).toBe(true);
    expect(redo(undone.doc, after)).not.toBeNull();
  });

  it('does not create an undo step that visibly does nothing', () => {
    const typed = type(startDoc(), emptyHistory, 'hi', 10);
    const before = undoEntryCount(typed.history);
    const noop: Operation = { type: 'DeleteText', blockId: bid('p1'), offset: 0, length: 0 };
    expect(undoEntryCount(recordOperation(typed.history, noop, [], 999))).toBe(before);
  });
});

describe('undo / redo', () => {
  it('undoes a coalesced word in one step', () => {
    const typed = type(startDoc(), emptyHistory, 'hello', 50);
    expect(blockText(typed.doc.blocks[0]!)).toBe('hello');

    const result = undo(typed.doc, typed.history);
    expect(result).not.toBeNull();
    expect(blockText(result!.doc.blocks[0]!)).toBe('');
  });

  it('undoes words one at a time when typing pauses between them', () => {
    const first = type(startDoc(), emptyHistory, 'foo', 20);
    const second = type(first.doc, first.history, 'bar', 20, 5000, 3);
    expect(blockText(second.doc.blocks[0]!)).toBe('foobar');

    const once = undo(second.doc, second.history)!;
    expect(blockText(once.doc.blocks[0]!)).toBe('foo');

    const twice = undo(once.doc, once.history)!;
    expect(blockText(twice.doc.blocks[0]!)).toBe('');
  });

  it('returns null when there is nothing to undo or redo', () => {
    const doc = startDoc();
    expect(undo(doc, emptyHistory)).toBeNull();
    expect(redo(doc, emptyHistory)).toBeNull();
    expect(canUndo(emptyHistory)).toBe(false);
    expect(canRedo(emptyHistory)).toBe(false);
  });

  it('round-trips undo then redo', () => {
    const typed = type(startDoc(), emptyHistory, 'hello', 50);
    const undone = undo(typed.doc, typed.history)!;
    expect(canRedo(undone.history)).toBe(true);

    const redone = redo(undone.doc, undone.history)!;
    expect(structurallyEqual(redone.doc, typed.doc)).toBe(true);
  });

  it('a new edit after undo truncates the redo stack', () => {
    const typed = type(startDoc(), emptyHistory, 'hello', 50);
    const undone = undo(typed.doc, typed.history)!;
    expect(canRedo(undone.history)).toBe(true);

    const branched = type(undone.doc, undone.history, 'x', 10, 10_000);
    expect(canRedo(branched.history)).toBe(false);
    expect(redo(branched.doc, branched.history)).toBeNull();
  });

  it('undoes a mixed-mark delete by replaying its inverse ops in order', () => {
    const doc = createDocument(did('d'), [
      {
        id: bid('p1'),
        type: 'paragraph',
        spans: [
          { text: 'he', marks: [] },
          { text: 'llo', marks: [{ type: 'bold' }] },
        ],
      },
    ]);
    const op: Operation = { type: 'DeleteText', blockId: bid('p1'), offset: 0, length: 5 };
    const applied = apply(doc, op);
    const history = recordOperation(emptyHistory, op, applied.inverse, 0);

    const result = undo(applied.doc, history)!;
    expect(structurallyEqual(result.doc, doc)).toBe(true);
  });
});
