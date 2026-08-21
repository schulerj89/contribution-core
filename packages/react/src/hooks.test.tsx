// @vitest-environment jsdom
/**
 * The claim this package exists to support: subscribing to a derived slice
 * means typing does not re-render a component whose slice did not change.
 *
 * Asserted in BOTH directions. "Zero re-renders" is trivially satisfied by
 * subscribing to nothing, so a test that only checks the zero is worthless.
 */

import { StrictMode, act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { asBlockId, asDocumentId, createDocument, createParagraph } from '@contribution/core';
import { ContributionEditor, createPostPaintScheduler } from '@contribution/dom';

import { useEditorCommand, useEditorSlice } from './index.js';

let container: HTMLElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

/**
 * Returns the editor together with an explicit flush.
 *
 * Subscriber notification is deferred to after paint, and jsdom never paints —
 * its `requestAnimationFrame` is a ~16ms timer that will not have fired by the
 * time a synchronous `act()` block asserts. So the test drives the boundary
 * itself rather than racing it, which is also how the dom package tests work.
 */
function makeEditor(): { editor: ContributionEditor; flush: () => void } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let sequence = 0;
  const scheduler = createPostPaintScheduler({ postAfterFrame: (callback) => callback() });
  const editor = new ContributionEditor({
    host,
    initialDocument: createDocument(asDocumentId('d'), [createParagraph(asBlockId('b0'), 'hello')]),
    ids: { newBlockId: () => asBlockId(`b${(sequence += 1)}`) },
    scheduler,
  });
  return { editor, flush: () => scheduler.flushSync() };
}

function render(element: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(element));
}

describe('useEditorSlice', () => {
  it('does NOT re-render when the subscribed slice is unchanged', () => {
    const { editor, flush } = makeEditor();
    const renders: number[] = [];

    function Probe() {
      // `canUndo` flips false -> true on the first edit and then stays true.
      useEditorSlice(editor, (s) => s.canUndo, false);
      const count = useRef(0);
      count.current += 1;
      renders.push(count.current);
      return null;
    }

    render(<Probe />);

    // First edit: the slice genuinely changes, so a re-render is correct.
    act(() => {
      editor.perform({ kind: 'insertText', text: 'a' });
      flush();
    });
    const afterFirst = renders.length;
    expect(afterFirst, 'the slice changed but nothing re-rendered').toBeGreaterThan(1);

    // Subsequent edits leave `canUndo` true. Nothing should re-render.
    act(() => {
      for (const text of ['b', 'c', 'd', 'e']) editor.perform({ kind: 'insertText', text });
      flush();
    });

    expect(renders.length - afterFirst, 'typing re-rendered a component that did not change').toBe(0);
    editor.dispose();
  });

  it('DOES re-render when the subscribed slice changes', () => {
    // The other direction. Subscribing to nothing passes the test above.
    const { editor, flush } = makeEditor();
    let renders = 0;

    function Probe() {
      useEditorSlice(editor, (s) => s.doc.version, -1);
      renders += 1;
      return null;
    }

    render(<Probe />);
    const before = renders;

    act(() => {
      editor.perform({ kind: 'insertText', text: 'x' });
      flush();
    });

    expect(renders, 'a changed slice did not reach React').toBeGreaterThan(before);
    editor.dispose();
  });

  it('uses the structural comparison for object slices', () => {
    // `selectionMarks` is a fresh array on every snapshot, so without a
    // structural `equals` every notification looks like a change.
    const { editor, flush } = makeEditor();
    let renders = 0;

    function Probe() {
      useEditorSlice(
        editor,
        (s) => s.selectionMarks,
        [],
        (a, b) => a.length === b.length && a.every((m, i) => m.type === b[i]?.type),
      );
      renders += 1;
      return null;
    }

    render(<Probe />);
    const before = renders;

    act(() => {
      for (const text of ['a', 'b', 'c']) editor.perform({ kind: 'insertText', text });
      flush();
    });

    expect(renders - before, 'an unchanged mark array re-rendered anyway').toBe(0);
    editor.dispose();
  });

  it('falls back cleanly when there is no editor yet', () => {
    // The editor is null on the first render, because the host does not exist
    // until React has committed it. Every consumer hits this path.
    let seen: boolean | null = null;
    function Probe() {
      seen = useEditorSlice(null, (s) => s.canUndo, false);
      return null;
    }
    render(<Probe />);
    expect(seen).toBe(false);
  });

  it('survives StrictMode double-mounting', () => {
    // StrictMode mounts, unmounts and remounts effects in development. A hook
    // that subscribes without cleaning up leaks a subscription to a disposed
    // store, which throws on the next notification.
    const { editor, flush } = makeEditor();
    function Probe() {
      useEditorSlice(editor, (s) => s.canUndo, false);
      return null;
    }

    render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    );

    expect(() =>
      act(() => {
        editor.perform({ kind: 'insertText', text: 'z' });
        flush();
      }),
    ).not.toThrow();
    editor.dispose();
  });
});

describe('useEditorCommand', () => {
  it('performs the command against the editor', () => {
    const { editor, flush } = makeEditor();
    let run: (() => void) | null = null;

    function Probe() {
      run = useEditorCommand(editor, { kind: 'insertText', text: '!' });
      return null;
    }

    render(<Probe />);
    act(() => {
      run?.();
      flush();
    });

    expect(editor.getDocument().blocks[0]).toMatchObject({ type: 'paragraph' });
    expect(JSON.stringify(editor.getDocument())).toContain('!');
    editor.dispose();
  });

  it('is a no-op when the editor is null rather than throwing', () => {
    let run: (() => void) | null = null;
    function Probe() {
      run = useEditorCommand(null, { kind: 'insertText', text: '!' });
      return null;
    }
    render(<Probe />);
    expect(() => run?.()).not.toThrow();
  });
});
