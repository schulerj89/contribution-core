import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ContributionEditor,
  createPostPaintScheduler,
  type EditorSnapshot,
  type InputIntent,
} from '@contribution/dom';
import { MetricsCollector } from '@contribution/perf';
import { asBlockId, createDocument, createParagraph, asDocumentId } from '@contribution/core';
import type { BlockId } from '@contribution/core';
import { MetricsPanel } from './Metrics.js';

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
interface Wiring {
  readonly editor: ContributionEditor;
  readonly collector: MetricsCollector;
}

export function Composer() {
  const hostRef = useRef<HTMLDivElement | null>(null);
  /**
   * State, not refs.
   *
   * These were refs plus a `ready` boolean, which is silently wrong under
   * StrictMode: the effect runs mount → cleanup → mount, `ready` is already
   * true on the second mount, so no re-render happens and the children keep
   * pointing at the DISPOSED first instances. The metrics panel dutifully
   * polled a dead collector and reported "no input sampled yet" forever.
   */
  const [wiring, setWiring] = useState<Wiring | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    // ONE scheduler, shared by the editor and the probe.
    //
    // The probe needs "after the next paint" and @contribution/perf may not
    // import @contribution/dom (peers cannot import peers), so the composition
    // happens here — which is the only place that knows the whole system
    // exists. See docs/ARCHITECTURE.md §1.
    const scheduler = createPostPaintScheduler({ view: window });
    const collector = new MetricsCollector({
      scheduleAfterPaint: (callback) => scheduler.schedule(callback),
    });

    let sequence = 0;
    const editor = new ContributionEditor({
      host,
      initialDocument: createDocument(asDocumentId('draft-1'), [
        createParagraph(asBlockId('b0'), 'Start composing.'),
        createParagraph(asBlockId('b1'), ''),
      ]),
      ids: { newBlockId: (): BlockId => asBlockId(`b${(sequence += 1)}-${Date.now()}`) },
      scheduler,
      hooks: {
        onInputStart: (startedAt) => collector.markInput(startedAt),
        onInputEnd: (timing) => {
          collector.recordApply(timing.applyMs);
          collector.recordPatch(timing.patchMs);
        },
      },
    });

    // Frame pacing needs a continuous rAF loop; the scheduler only runs when
    // there is work. Kept separate so an idle editor still reports dropped
    // frames caused by something else on the page.
    let frameHandle = requestAnimationFrame(function onFrame(timestamp) {
      collector.markFrame(timestamp);
      frameHandle = requestAnimationFrame(onFrame);
    });

    setWiring({ editor, collector });

    return () => {
      cancelAnimationFrame(frameHandle);
      editor.dispose();
      collector.dispose();
      scheduler.dispose();
      setWiring(null);
    };
  }, []);

  return (
    <>
      <Toolbar editor={wiring?.editor ?? null} />
      <div
        ref={hostRef}
        className="composer"
        spellCheck
        suppressContentEditableWarning
        // No children, ever. React must not own this subtree.
      />
      <Stats editor={wiring?.editor ?? null} />
      <MetricsPanel collector={wiring?.collector ?? null} editor={wiring?.editor ?? null} />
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

function Toolbar({ editor }: { editor: ContributionEditor | null }) {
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
        disabled={!editor}
        aria-pressed={hasMark('bold')}
        onMouseDown={(event) => event.preventDefault()}
        onClick={run({ kind: 'toggleMark', markType: 'bold' })}
      >
        <strong>B</strong>
      </button>
      <button
        type="button"
        disabled={!editor}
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

function Stats({ editor }: { editor: ContributionEditor | null }) {
  const snapshot = useEditorSnapshot(editor);
  if (!snapshot) return null;

  const chars = snapshot.doc.blocks.reduce(
    (total, block) => total + ('spans' in block ? block.spans.reduce((n, s) => n + s.text.length, 0) : 0),
    0,
  );

  return (
    <p className="panel__note composer__stats">
      {snapshot.doc.blocks.length} blocks · {chars} chars · v{snapshot.doc.version}
    </p>
  );
}
