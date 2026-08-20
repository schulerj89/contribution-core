import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ContributionEditor,
  type EditorSnapshot,
  type InputIntent,
} from '@contribution/dom';
import { asBlockId, createDocument, createParagraph, asDocumentId } from '@contribution/core';
import type { BlockId } from '@contribution/core';

/**
 * The React ↔ editor seam.
 *
 * React mounts the host div ONCE and never re-renders it — note the empty
 * dependency array and the absence of any children. Everything inside is owned
 * by @contribution/dom. React owns the toolbar and the stats readout, which
 * update at most once per frame via the post-paint scheduler.
 *
 * Milestone 5 replaces the ad-hoc `useSyncExternalStore` here with selector
 * subscriptions, so the toolbar stops re-rendering on plain text entry. That it
 * currently DOES re-render is the baseline Milestone 5 has to improve on — and
 * the counter below makes it visible rather than theoretical.
 */
export function Composer() {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<ContributionEditor | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let sequence = 0;
    const editor = new ContributionEditor({
      host,
      initialDocument: createDocument(asDocumentId('draft-1'), [
        createParagraph(asBlockId('b0'), 'Start composing.'),
        createParagraph(asBlockId('b1'), ''),
      ]),
      ids: { newBlockId: (): BlockId => asBlockId(`b${(sequence += 1)}-${Date.now()}`) },
    });

    editorRef.current = editor;
    setReady(true);
    return () => {
      editor.dispose();
      editorRef.current = null;
    };
  }, []);

  return (
    <>
      <Toolbar editor={editorRef.current} ready={ready} />
      <div
        ref={hostRef}
        className="composer"
        spellCheck
        suppressContentEditableWarning
        // No children, ever. React must not own this subtree.
      />
      <Stats editor={editorRef.current} ready={ready} />
    </>
  );
}

function useEditorSnapshot(editor: ContributionEditor | null): EditorSnapshot | null {
  const subscribe = useCallback(
    (listener: () => void) => (editor ? editor.subscribe(listener) : () => {}),
    [editor],
  );
  const getSnapshot = useCallback(() => editor?.getSnapshot() ?? null, [editor]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function Toolbar({ editor, ready }: { editor: ContributionEditor | null; ready: boolean }) {
  const snapshot = useEditorSnapshot(editor);
  const renders = useRef(0);
  renders.current += 1;

  const run = (intent: InputIntent) => () => editor?.perform(intent);
  const hasMark = (type: 'bold' | 'italic') =>
    snapshot?.selectionMarks.some((mark) => mark.type === type) ?? false;

  return (
    <div className="toolbar">
      <button
        type="button"
        disabled={!ready}
        aria-pressed={hasMark('bold')}
        onMouseDown={(event) => event.preventDefault()}
        onClick={run({ kind: 'toggleMark', markType: 'bold' })}
      >
        <strong>B</strong>
      </button>
      <button
        type="button"
        disabled={!ready}
        aria-pressed={hasMark('italic')}
        onMouseDown={(event) => event.preventDefault()}
        onClick={run({ kind: 'toggleMark', markType: 'italic' })}
      >
        <em>I</em>
      </button>
      <span className="toolbar__spacer" />
      <button type="button" disabled={!snapshot?.canUndo} onClick={() => editor?.undo()}>
        Undo
      </button>
      <button type="button" disabled={!snapshot?.canRedo} onClick={() => editor?.redo()}>
        Redo
      </button>
      <span className="toolbar__renders" title="Toolbar React renders — Milestone 5 drives this down">
        renders: {renders.current}
      </span>
    </div>
  );
}

function Stats({ editor, ready }: { editor: ContributionEditor | null; ready: boolean }) {
  const snapshot = useEditorSnapshot(editor);
  if (!ready || !snapshot) return null;

  const chars = snapshot.doc.blocks.reduce(
    (total, block) => total + ('spans' in block ? block.spans.reduce((n, s) => n + s.text.length, 0) : 0),
    0,
  );

  return (
    <p className="panel__note composer__stats">
      {snapshot.doc.blocks.length} blocks · {chars} chars · v{snapshot.doc.version}
      {' — '}latency instrumentation lands in Milestone 4; no timings are shown because none
      have been measured.
    </p>
  );
}
