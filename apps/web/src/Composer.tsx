import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ContributionEditor,
  createPostPaintScheduler,
  type EditorSnapshot,
  type InputIntent,
} from '@contribution/dom';
import { MetricsCollector } from '@contribution/perf';
import { IndexedDbDraftStore } from '@contribution/persistence';
import { MockSyncServer, MockTransport, PROFILES, SyncEngine } from '@contribution/sync';
import {
  asBlockId,
  asClientId,
  asDocumentId,
  asDraftId,
  asOpId,
  createDocument,
  createParagraph,
} from '@contribution/core';
import type { BlockId, ContributionDocument } from '@contribution/core';
import { MetricsPanel } from './Metrics.js';
import { SyncPanel } from './SyncPanel.js';

/**
 * The React ↔ editor seam.
 *
 * React mounts the host div ONCE and never re-renders it — note the empty
 * dependency array and the absence of any children. Everything inside is owned
 * by @contribution/dom. React owns the toolbar and the stats readout, which
 * update at most once per frame via the post-paint scheduler.
 *
 * Milestone 7 replaces the ad-hoc `useSyncExternalStore` here with selector
 * subscriptions, so the toolbar stops re-rendering on plain text entry. That it
 * currently DOES re-render is the baseline Milestone 7 has to improve on — and
 * the counter below makes it visible rather than theoretical.
 */
const DRAFT_ID = asDraftId('draft-1');

/**
 * Stable per-installation id.
 *
 * Persisted so a reopened tab keeps its identity: operation ids are the unit of
 * sync idempotency, and a client that reintroduces itself under a new name on
 * every load would defeat server-side deduplication.
 */
const CLIENT_ID = asClientId(
  localStorage.getItem('contribution.clientId') ??
    (() => {
      const id = `client-${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem('contribution.clientId', id);
      return id;
    })(),
);

const FRESH_DOCUMENT = (): ContributionDocument =>
  createDocument(asDocumentId('draft-1'), [
    createParagraph(asBlockId('b0'), 'Start composing.'),
    createParagraph(asBlockId('b1'), ''),
  ]);

interface Wiring {
  readonly editor: ContributionEditor;
  readonly collector: MetricsCollector;
  readonly store: IndexedDbDraftStore;
  readonly sync: SyncEngine;
  readonly transport: MockTransport;
}

interface RecoveryState {
  readonly replayedOps?: number;
  readonly pendingOps?: number;
  readonly error?: string;
  /** The user typed before storage answered; their edits won. */
  readonly skipped?: boolean;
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
  const [recovery, setRecovery] = useState<RecoveryState | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;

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

    const store = new IndexedDbDraftStore({
      draftId: DRAFT_ID,
      now: () => performance.now(),
      scheduleAfterPaint: (callback) => scheduler.schedule(callback),
    });

    // The mock backend lives in the page. It genuinely applies operations and
    // genuinely deduplicates by opId, which is what makes the lost-ack demo
    // mean something rather than being an animation.
    const server = new MockSyncServer(asDocumentId('draft-1'));
    // The server must know the document the client is starting from, or the
    // first operation addresses a block it has never seen. Real initial-document
    // negotiation is NOT built — see MockSyncServer.setBaseline.
    server.setBaseline(FRESH_DOCUMENT());
    const transport = new MockTransport({ server, profile: PROFILES.online });
    const sync = new SyncEngine({
      transport,
      clientId: CLIENT_ID,
      now: () => Date.now(),
      schedule: (delayMs, callback) => {
        const handle = window.setTimeout(callback, delayMs);
        return () => window.clearTimeout(handle);
      },
      // Acknowledged operations are marked in IndexedDB so recovery stops
      // handing them back to the queue.
      onAcked: (opIds, serverVersion) => {
        void opIds;
        void serverVersion;
      },
    });
    sync.start();

    let sequence = 0;
    let clientSeq = 0;
    const editor = new ContributionEditor({
      host,
      initialDocument: FRESH_DOCUMENT(),
      ids: { newBlockId: (): BlockId => asBlockId(`b${(sequence += 1)}-${Date.now()}`) },
      scheduler,
      hooks: {
        onInputStart: (startedAt) => collector.markInput(startedAt),
        onInputEnd: (timing) => {
          collector.recordApply(timing.applyMs);
          collector.recordPatch(timing.patchMs);
        },
        // Runs AFTER paint. This is the seam the hot-path guard protects: the
        // editor knows nothing about IndexedDB, and persistence never sees a
        // keystroke.
        onOperations: (ops, doc) => {
          for (const op of ops) {
            const logged = {
              opId: asOpId(`${CLIENT_ID}-${(clientSeq += 1)}`),
              clientId: CLIENT_ID,
              seq: 0, // assigned by the store
              baseVersion: doc.version,
              op,
              createdAt: Date.now(),
            };
            // Local durability FIRST, then the network. The local store is
            // canonical; sync is replication (docs/OFFLINE-SYNC.md).
            sync.enqueue(logged);
            store.enqueue(
              logged,
              doc,
              {
                draftId: DRAFT_ID,
                lifecycle: 'dirty',
                updatedAt: Date.now(),
                lastAckedSeq: 0,
                targetCommunityId: null,
              },
            );
          }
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

    setWiring({ editor, collector, store, sync, transport });

    // Recovery is async, so the editor mounts with a fresh document and is
    // replaced once storage answers. Doing it the other way round — waiting
    // for IndexedDB before showing anything — would put a database read
    // between the user and their cursor.
    void store
      .open()
      .then((recovered) => {
        if (cancelled || !recovered) return;

        // The other half of the pre-load race. The store buffers operations
        // typed before recovery lands; this stops the recovered document from
        // overwriting them on screen. Version > 0 means the user already
        // edited, and their keystrokes outrank a stale disk read.
        if (editor.getDocument().version > 0) {
          setRecovery({ skipped: true, replayedOps: recovered.replayedOpCount });
          return;
        }

        editor.replaceDocument(recovered.document);
        // Re-baseline: the recovered document is the state the pending
        // operations were authored against, minus those operations. Replaying
        // them onto the recovered document itself would double-apply, so the
        // baseline is the document as the server would have had it.
        server.setBaseline(recovered.document);
        // Operations that were durable but never acknowledged are owed to the
        // server exactly like fresh ones.
        sync.restore(recovered.pendingOps);
        setRecovery({
          replayedOps: recovered.replayedOpCount,
          pendingOps: recovered.pendingOps.length,
        });
      })
      .catch((error: unknown) => {
        // A draft that will not load must be loud, not silently replaced by an
        // empty one — that is indistinguishable from losing the user's work.
        console.error('[persistence] recovery failed', error);
        setRecovery({ error: String(error) });
      });

    // The last line of defence for the batching window: on tab hide there may
    // be no next frame, so flush synchronously rather than hoping for one.
    const onHide = () => {
      if (document.visibilityState === 'hidden') store.flush('visibility-change');
    };
    document.addEventListener('visibilitychange', onHide);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onHide);
      cancelAnimationFrame(frameHandle);
      editor.dispose();
      collector.dispose();
      sync.stop();
      store.close();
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
      <Stats editor={wiring?.editor ?? null} store={wiring?.store ?? null} recovery={recovery} />
      <SyncPanel sync={wiring?.sync ?? null} transport={wiring?.transport ?? null} />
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
      <span className="toolbar__renders" title="Toolbar React renders — Milestone 7 drives this down">
        renders: {renders.current}
      </span>
    </div>
  );
}

function Stats({
  editor,
  store,
  recovery,
}: {
  editor: ContributionEditor | null;
  store: IndexedDbDraftStore | null;
  recovery: RecoveryState | null;
}) {
  const snapshot = useEditorSnapshot(editor);
  // Durability changes when IndexedDB commits, which React has no way to
  // observe. Polling is the honest mechanism, and it is off the hot path.
  const [unsaved, setUnsaved] = useState(0);
  useEffect(() => {
    if (!store) return;
    const handle = window.setInterval(() => setUnsaved(store.unsavedCount), 150);
    return () => window.clearInterval(handle);
  }, [store]);

  if (!snapshot) return null;

  const chars = snapshot.doc.blocks.reduce(
    (total, block) => total + ('spans' in block ? block.spans.reduce((n, s) => n + s.text.length, 0) : 0),
    0,
  );

  return (
    <p className="panel__note composer__stats">
      {snapshot.doc.blocks.length} blocks · {chars} chars · v{snapshot.doc.version}
      {' · '}
      {recovery?.error ? (
        <span className="composer__recovery composer__recovery--error">
          recovery failed — {recovery.error}
        </span>
      ) : recovery?.skipped ? (
        <span className="composer__recovery">edited before recovery — kept your text</span>
      ) : recovery ? (
        <span className="composer__recovery">
          recovered draft ({recovery.replayedOps} ops replayed)
        </span>
      ) : (
        <span className="composer__recovery">new draft</span>
      )}
      {unsaved > 0 ? ` · ${unsaved} unsaved` : ' · saved'}
    </p>
  );
}
