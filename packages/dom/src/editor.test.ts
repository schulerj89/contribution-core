// @vitest-environment jsdom
/**
 * End-to-end editor behaviour, plus the hot-path guard.
 *
 * The guard test is the most important one in the repo: everything else
 * verifies that the code works, that one verifies the ARCHITECTURE still holds.
 * Without it, "we keep networking and persistence off the typing path" decays
 * into a comment within a quarter.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { blockText, createDocument, createParagraph, documentText } from '@contribution/core';
import type { Operation } from '@contribution/core';
import { ContributionEditor, marksEqual } from './editor.js';
import type { EditorHooks } from './editor.js';
import type { InputTiming } from './editor.js';
import type { PostPaintScheduler } from './scheduler.js';
import { bid, did } from './testing/support.js';

/** A scheduler whose flush point the test controls, so "before paint" and
 *  "after paint" are precisely separable. */
function manualScheduler(): PostPaintScheduler & { flush(): void; pending(): number } {
  let tasks: (() => void)[] = [];
  return {
    schedule: (task) => tasks.push(task),
    flushSync: () => {
      const pending = tasks;
      tasks = [];
      pending.forEach((task) => task());
    },
    dispose: () => (tasks = []),
    flush() {
      this.flushSync();
    },
    pending: () => tasks.length,
  };
}

let host: HTMLElement;
let scheduler: ReturnType<typeof manualScheduler>;
let editor: ContributionEditor;
let counter = 0;

/**
 * Replaces the current editor entirely — fresh host, fresh scheduler.
 *
 * Two editors on one host both listen for `beforeinput` and both handle the
 * same event, which is a confusing way to fail.
 */
function makeEditor(blocks: Parameters<typeof createDocument>[1], hooks?: EditorHooks) {
  editor?.dispose();
  document.body.innerHTML = '';
  host = document.createElement('div');
  document.body.appendChild(host);
  scheduler = manualScheduler();
  editor = new ContributionEditor({
    host,
    initialDocument: createDocument(did('d'), blocks),
    ids: { newBlockId: () => bid(`n${(counter += 1)}`) },
    scheduler,
    now: () => 0,
    ...(hooks ? { hooks } : {}),
  });
  return editor;
}

function setup(text = 'hello') {
  makeEditor([createParagraph(bid('p1'), text)]);
}

function caretAt(blockId: string, offset: number): void {
  const element = host.querySelector(`[data-block-id="${blockId}"]`) as HTMLElement;
  const node = element.firstChild ?? element;
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  selection.addRange(range);
}

/**
 * Applies the default action of an input event the way a browser would.
 *
 * jsdom dispatches events but never performs their default action, so a test
 * that only fires `beforeinput` is simulating a browser that does nothing when
 * you decline to preventDefault. The editor now deliberately declines for
 * plain text — it lets the browser insert and reads the result back — so a
 * harness that does not insert is testing a world that does not exist.
 */
function browserDefault(inputType: string, data: string | null): void {
  const selection = document.getSelection();
  if (!selection || selection.rangeCount === 0) return;
  const range = selection.getRangeAt(0);
  const target = range.startContainer;
  if (target.nodeType !== Node.TEXT_NODE) return;
  const text = target as Text;
  const offset = range.startOffset;

  if (inputType === 'insertText' && data !== null) {
    text.insertData(offset, data);
    moveCaret(text, offset + data.length);
  } else if (inputType === 'deleteContentBackward' && offset > 0) {
    text.deleteData(offset - 1, 1);
    moveCaret(text, offset - 1);
  } else if (inputType === 'deleteContentForward' && offset < text.length) {
    text.deleteData(offset, 1);
    moveCaret(text, offset);
  }
}

function moveCaret(node: Text, offset: number): void {
  const selection = document.getSelection()!;
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

/** Dispatches `beforeinput`, and if it is not prevented, does what the browser
 *  would do next: apply the change and fire `input`. */
function dispatchInput(inputType: string, data: string | null): boolean {
  const notPrevented = host.dispatchEvent(
    new InputEvent('beforeinput', { inputType, data, bubbles: true, cancelable: true }),
  );
  if (notPrevented) {
    browserDefault(inputType, data);
    host.dispatchEvent(new InputEvent('input', { inputType, data, bubbles: true }));
  }
  return notPrevented;
}

function typeCharacter(char: string): boolean {
  return dispatchInput('insertText', char);
}

beforeEach(() => setup());
afterEach(() => editor.dispose());

describe('typing', () => {
  it('applies the operation and updates the DOM synchronously', () => {
    caretAt('p1', 5);
    typeCharacter('!');
    expect(documentText(editor.getDocument())).toBe('hello!');
    expect(host.textContent).toBe('hello!');
  });

  it('lets the browser insert plain text, and owns structural input', () => {
    // The split that makes iOS work. Owning plain text means restoring the
    // caret on every keystroke, and doing that inside a prevented `beforeinput`
    // desyncs Safari's editing state. Structure is still ours, because a
    // browser-authored block split is DOM we cannot invert.
    caretAt('p1', 5);
    expect(typeCharacter('!'), 'plain text should be left to the browser').toBe(true);

    caretAt('p1', 3);
    const enter = host.dispatchEvent(
      new InputEvent('beforeinput', { inputType: 'insertParagraph', bubbles: true, cancelable: true }),
    );
    expect(enter, 'a block split must not be left to the browser').toBe(false);
  });

  it('owns a backspace that would merge two blocks', () => {
    // Deleting at offset 0 is a MergeBlock, not a text edit.
    makeEditor([createParagraph(bid('p1'), 'one'), createParagraph(bid('p2'), 'two')]);
    caretAt('p2', 0);
    expect(dispatchInput('deleteContentBackward', null), 'a merge was delegated').toBe(false);
    expect(documentText(editor.getDocument())).toBe('onetwo');
  });

  it('lets the browser handle a backspace inside a block', () => {
    caretAt('p1', 5);
    expect(dispatchInput('deleteContentBackward', null)).toBe(true);
    expect(documentText(editor.getDocument()), 'the model did not follow the browser').toBe('hell');
    expect(host.textContent).toBe('hell');
  });

  it('leaves the caret after the inserted character', () => {
    caretAt('p1', 2);
    typeCharacter('X');
    const selection = document.getSelection()!;
    expect((selection.anchorNode as Text).data).toBe('heXllo');
    expect(selection.anchorOffset).toBe(3);
  });

  it('does not preventDefault for input it cannot handle', () => {
    caretAt('p1', 0);
    const handled = host.dispatchEvent(
      new InputEvent('beforeinput', {
        inputType: 'deleteWordBackward',
        bubbles: true,
        cancelable: true,
      }),
    );
    // Not prevented: the browser keeps it and we resync, rather than silently
    // swallowing the user's input.
    expect(handled).toBe(true);
  });

  it('splits a block on Enter', () => {
    caretAt('p1', 2);
    host.dispatchEvent(
      new InputEvent('beforeinput', { inputType: 'insertParagraph', bubbles: true, cancelable: true }),
    );
    expect(editor.getDocument().blocks).toHaveLength(2);
    expect(host.children).toHaveLength(2);
    expect(blockText(editor.getDocument().blocks[1]!)).toBe('llo');
  });

  it('merges blocks on backspace at offset 0', () => {
    caretAt('p1', 2);
    host.dispatchEvent(
      new InputEvent('beforeinput', { inputType: 'insertParagraph', bubbles: true, cancelable: true }),
    );
    const secondId = editor.getDocument().blocks[1]!.id;
    caretAt(secondId, 0);
    host.dispatchEvent(
      new InputEvent('beforeinput', {
        inputType: 'deleteContentBackward',
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(editor.getDocument().blocks).toHaveLength(1);
    expect(documentText(editor.getDocument())).toBe('hello');
  });
});

describe('keyboard commands', () => {
  it('undoes and redoes through the operation log, not the browser history', () => {
    caretAt('p1', 5);
    typeCharacter('!');
    expect(documentText(editor.getDocument())).toBe('hello!');

    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(documentText(editor.getDocument())).toBe('hello');
    expect(host.textContent).toBe('hello');

    host.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(documentText(editor.getDocument())).toBe('hello!');
  });

  it('toggles bold on the selection', () => {
    const text = host.querySelector('[data-block-id="p1"]')!.firstChild as Text;
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 5);
    selection.addRange(range);

    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(host.innerHTML).toContain('<strong>hello</strong>');
  });
});

describe('hot-path guard', () => {
  it('performs NO network, storage, or serialization work before paint', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const idbSpy = vi.fn();
    vi.stubGlobal('indexedDB', { open: idbSpy });
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    caretAt('p1', 5);
    typeCharacter('!');

    // The character is on screen…
    expect(host.textContent).toBe('hello!');
    // …and none of this happened to put it there.
    expect(fetchSpy, 'fetch was called in the input task').not.toHaveBeenCalled();
    expect(idbSpy, 'IndexedDB was opened in the input task').not.toHaveBeenCalled();
    expect(stringifySpy, 'the document was serialized in the input task').not.toHaveBeenCalled();

    stringifySpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it('defers subscriber notification until after paint', () => {
    const notified = vi.fn();
    editor.subscribe(notified);

    caretAt('p1', 5);
    typeCharacter('!');

    expect(notified, 'subscribers were notified inside the input task').not.toHaveBeenCalled();
    expect(scheduler.pending()).toBeGreaterThan(0);

    scheduler.flush();
    expect(notified).toHaveBeenCalledTimes(1);
  });

  it('defers the operation hook — the seam persistence and sync attach to', () => {
    const seen: Operation[] = [];
    makeEditor([createParagraph(bid('p1'), 'hello')], {
      onOperations: (ops) => seen.push(...ops),
    });

    caretAt('p1', 5);
    typeCharacter('!');
    expect(seen, 'the operation hook ran inside the input task').toHaveLength(0);

    scheduler.flush();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.type).toBe('InsertText');
  });

  it('reports that typing one character touched exactly one block', () => {
    let timing: InputTiming | null = null;
    makeEditor(
      [
        createParagraph(bid('p1'), 'one'),
        createParagraph(bid('p2'), 'two'),
        createParagraph(bid('p3'), 'three'),
      ],
      { onInputEnd: (measured) => (timing = measured) },
    );

    caretAt('p2', 3);
    typeCharacter('!');

    expect(timing).not.toBeNull();
    const observed = timing as unknown as InputTiming;
    // Nothing was patched: the browser had already drawn the character before
    // the editor was told about it. The cost of a keystroke on this path is the
    // model update alone, which is what makes it worth measuring separately.
    expect(observed.stats.blocksSkipped).toBe(3);
    expect(observed.stats.blocksTextUpdated + observed.stats.blocksRebuilt).toBe(0);
    expect(observed.patchMs).toBe(0);
    expect(observed.selectionMs).toBe(0);
  });
});

describe('instrumentation seam', () => {
  it('reports the input start timestamp synchronously, inside the task', () => {
    // The probe needs t0 from within the input task. Anything later has
    // already lost the number it was trying to capture.
    const starts: number[] = [];
    makeEditor([createParagraph(bid('p1'), 'hello')], {
      onInputStart: (startedAt) => starts.push(startedAt),
    });

    caretAt('p1', 5);
    typeCharacter('!');
    expect(starts).toHaveLength(1);
  });

  it('separates apply, patch, and total task time', () => {
    // Separating them is what tells you whether a regression is in the model
    // or in the DOM; the remainder tells you it is in neither.
    let timing: InputTiming | null = null;
    makeEditor([createParagraph(bid('p1'), 'hello')], {
      onInputEnd: (measured) => (timing = measured),
    });
    // The editor's injected `now` is fixed at 0 by makeEditor, so the shape of
    // the record is what matters here, not the values.
    caretAt('p1', 5);
    typeCharacter('!');

    const observed = timing as unknown as InputTiming;
    expect(observed).not.toBeNull();
    expect(observed.startedAt).toBe(0);
    expect(typeof observed.applyMs).toBe('number');
    expect(typeof observed.patchMs).toBe('number');
    expect(typeof observed.taskMs).toBe('number');
  });

  it('takes no timing readings at all when uninstrumented', () => {
    // Instrumentation must not become part of the cost of typing. With no
    // onInputEnd hook, `now` is read once for the history timestamp and
    // nowhere else.
    const reads = vi.fn(() => 0);
    document.body.innerHTML = '';
    const bareHost = document.createElement('div');
    document.body.appendChild(bareHost);
    const bare = new ContributionEditor({
      host: bareHost,
      initialDocument: createDocument(did('d'), [createParagraph(bid('p1'), 'hello')]),
      ids: { newBlockId: () => bid('n') },
      scheduler: manualScheduler(),
      now: reads,
    });

    const text = bareHost.querySelector('[data-block-id="p1"]')!.firstChild!;
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    const range = document.createRange();
    range.setStart(text, 5);
    range.collapse(true);
    selection.addRange(range);

    bareHost.dispatchEvent(
      new InputEvent('beforeinput', {
        inputType: 'insertText',
        data: '!',
        bubbles: true,
        cancelable: true,
      }),
    );
    // Not prevented, so the browser inserts and then reports it — without this
    // the editor is never told anything happened and reads no clock at all,
    // which would make this assertion vacuous.
    (text as Text).insertData(5, '!');
    bareHost.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: '!', bubbles: true }));

    expect(reads).toHaveBeenCalledTimes(1);
    bare.dispose();
  });
});

describe('P4 — selector subscriptions', () => {
  // The mechanism that stops React re-rendering the chrome on every keystroke.
  // Tested here, without React, because the logic is not React's.

  it('does not notify when the selected slice is unchanged', () => {
    const marks = vi.fn();
    editor.subscribeTo((s) => s.selectionMarks, marks, marksEqual);

    caretAt('p1', 5);
    typeCharacter('a');
    typeCharacter('b');
    scheduler.flush();

    // Typing plain text bumps `doc` and `selection` but leaves marks identical.
    expect(marks, 'a marks selector fired on plain typing').not.toHaveBeenCalled();
  });

  it('DOES notify when the slice actually changes', () => {
    // Both directions matter. A selector that never fires is indistinguishable
    // from one that is broken, and "no re-renders" is trivially satisfiable by
    // subscribing to nothing.
    const marks = vi.fn();
    editor.subscribeTo((s) => s.selectionMarks, marks, marksEqual);

    const text = host.querySelector('[data-block-id="p1"]')!.firstChild as Text;
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 5);
    selection.addRange(range);

    host.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }),
    );
    scheduler.flush();

    expect(marks).toHaveBeenCalledTimes(1);
    expect(marks.mock.calls[0]![0]).toEqual([{ type: 'bold' }]);
  });

  it('uses structural equality for slices that are arrays', () => {
    // `selectionMarks` is rebuilt on every snapshot, so Object.is always
    // reports a change and the selector would buy nothing.
    const withDefault = vi.fn();
    const withStructural = vi.fn();
    editor.subscribeTo((s) => s.selectionMarks, withDefault);
    editor.subscribeTo((s) => s.selectionMarks, withStructural, marksEqual);

    caretAt('p1', 5);
    typeCharacter('x');
    scheduler.flush();

    expect(withDefault, 'Object.is should see a new array each time').toHaveBeenCalled();
    expect(withStructural).not.toHaveBeenCalled();
  });

  it('notifies a document selector, since that genuinely changes', () => {
    const docs = vi.fn();
    editor.subscribeTo((s) => s.doc, docs);
    caretAt('p1', 5);
    typeCharacter('!');
    scheduler.flush();
    expect(docs).toHaveBeenCalledTimes(1);
  });

  it('selectorStore returns a referentially stable snapshot between changes', () => {
    // useSyncExternalStore loops forever if getSnapshot returns a fresh value
    // each call. The cache lives in the editor so every call site gets it.
    const store = editor.selectorStore((s) => s.selectionMarks, marksEqual);
    const first = store.getSnapshot();
    expect(store.getSnapshot()).toBe(first);

    caretAt('p1', 5);
    typeCharacter('y');
    scheduler.flush();
    expect(store.getSnapshot(), 'marks changed on plain typing').toBe(first);
  });

  it('stops notifying once unsubscribed', () => {
    const seen = vi.fn();
    const stop = editor.subscribeTo((s) => s.doc, seen);
    caretAt('p1', 5);
    typeCharacter('1');
    scheduler.flush();
    expect(seen).toHaveBeenCalledTimes(1);

    stop();
    typeCharacter('2');
    scheduler.flush();
    expect(seen).toHaveBeenCalledTimes(1);
  });
});

describe('snapshot', () => {
  it('exposes undo availability for the toolbar', () => {
    expect(editor.getSnapshot().canUndo).toBe(false);
    caretAt('p1', 5);
    typeCharacter('!');
    expect(editor.getSnapshot().canUndo).toBe(true);
    expect(editor.getSnapshot().canRedo).toBe(false);
  });

  it('reports the marks that typing would inherit', () => {
    caretAt('p1', 5);
    typeCharacter('!');
    expect(editor.getSnapshot().selectionMarks).toEqual([]);
  });
});

/**
 * Composition — the path EVERY keystroke takes on a phone.
 *
 * Android and iOS keyboards compose even for plain Latin text when predictive
 * text is on, so `beforeinput`/`insertText` is the desktop path and this is the
 * mobile one. The distinguishing detail, and the one a synthetic probe omits:
 * the browser MUTATES THE DOM ITSELF during composition. Any test that fires
 * composition events without also writing the text into the DOM tests nothing,
 * because the bug lives in the gap between the mutated DOM and the model.
 */
describe('composition (mobile soft keyboards)', () => {
  /** Composes `text`, mutating the DOM the way a real browser does. */
  function compose(blockId: string, at: number, text: string): void {
    caretAt(blockId, at);
    host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));

    // The browser writes the composed text in and moves the caret after it.
    const element = host.querySelector(`[data-block-id="${blockId}"]`) as HTMLElement;
    const node = element.firstChild as Text;
    node.insertData(at, text);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    const range = document.createRange();
    range.setStart(node, at + text.length);
    range.collapse(true);
    selection.addRange(range);

    host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: text }));
  }

  it('composed text lands once, at the right place', () => {
    setup('hello');
    compose('p1', 5, ' there');

    expect(documentText(editor.getDocument())).toBe('hello there');
    expect(host.textContent, 'the DOM and the model disagree').toBe('hello there');
  });

  it('composing mid-block inserts at the caret, not at the end', () => {
    setup('hello world');
    compose('p1', 5, ' big');
    expect(documentText(editor.getDocument())).toBe('hello big world');
  });

  it('composing twice in a row does not duplicate or drop text', () => {
    setup('a');
    compose('p1', 1, 'bc');
    compose('p1', 3, 'de');
    expect(documentText(editor.getDocument())).toBe('abcde');
  });

  it('an empty composition leaves the document unchanged', () => {
    setup('hello');
    caretAt('p1', 5);
    host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
    expect(documentText(editor.getDocument())).toBe('hello');
  });
});

/**
 * iOS autocorrect — reconstructed from a real iPhone event log.
 *
 * Safari fires `insertReplacementText` with **null data** when it fixes a typo:
 *
 *   046 beforeinput inputType=insertReplacementText isComposing=false
 *   047 input       inputType=insertReplacementText isComposing=false
 *
 * We cannot model that (there is no text in the event), so we decline it and
 * the browser applies it — which is correct, and is what `intentFromInputEvent`
 * documents. The bug was that nothing reconciled afterwards, so the model kept
 * the typo, and the next keystroke patched the correction off the screen.
 */
describe('resync after an input we did not take', () => {
  /** The browser edits the DOM itself, then tells us it happened. */
  function browserEdits(blockId: string, mutate: (element: HTMLElement) => void): void {
    const element = host.querySelector(`[data-block-id="${blockId}"]`) as HTMLElement;
    // Declined: null data, so no intent, so no preventDefault.
    host.dispatchEvent(
      new InputEvent('beforeinput', {
        inputType: 'insertReplacementText',
        data: null,
        bubbles: true,
        cancelable: true,
      }),
    );
    mutate(element);
    host.dispatchEvent(new InputEvent('input', { inputType: 'insertReplacementText', bubbles: true }));
  }

  it('adopts an autocorrection instead of reverting it', () => {
    setup('wormimg');
    browserEdits('p1', (element) => {
      (element.firstChild as Text).replaceData(0, 7, 'working');
    });

    expect(documentText(editor.getDocument()), 'the model kept the typo').toBe('working');

    // The failure users actually saw: the NEXT keystroke re-rendered from a
    // stale model and wiped the correction.
    caretAt('p1', 7);
    typeCharacter('!');
    expect(host.textContent, 'the correction vanished on the next keystroke').toBe('working!');
    expect(documentText(editor.getDocument())).toBe('working!');
  });

  it('keeps marks outside the corrected range', () => {
    // Reconciling by rewriting the whole block would discard every mark in it.
    makeEditor([
      {
        id: bid('p1'),
        type: 'paragraph',
        spans: [
          { text: 'bold', marks: [{ type: 'bold' }] },
          { text: ' teh', marks: [] },
        ],
      },
    ]);

    browserEdits('p1', (element) => {
      const last = element.lastChild as Text;
      last.replaceData(0, 4, ' the');
    });

    expect(documentText(editor.getDocument())).toBe('bold the');
    expect(host.querySelector('strong')?.textContent, 'the bold run was lost').toBe('bold');
  });

  it('a declined input that changed nothing produces no operation', () => {
    setup('hello');
    const before = editor.getDocument().version;
    browserEdits('p1', () => {});
    expect(editor.getDocument().version, 'reconciliation invented an edit').toBe(before);
  });

  it('does not reconcile after an input we DID take', () => {
    // Ordinary typing must not pay for this path at all.
    setup('hello');
    caretAt('p1', 5);
    typeCharacter('!');
    host.dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }));
    expect(documentText(editor.getDocument())).toBe('hello!');
  });
});
