import { useEffect, useRef, useState } from 'react';
import {
  ContributionEditor,
  createPostPaintScheduler,
  marksEqual,
  type InputIntent,
} from '@contribution/dom';
import { MetricsCollector } from '@contribution/perf';
import { IndexedDbDraftStore } from '@contribution/persistence';
import { MockSyncServer, MockTransport, PROFILES, SyncEngine } from '@contribution/sync';
import { MockRecommendationProvider, RecommendationScheduler } from '@contribution/community';
import {
  MockMediaBackend,
  NO_FAILURES,
  UploadManager,
  WorkerChunkHasher,
  blocksPublish,
} from '@contribution/media';
import {
  asBlockId,
  asClientId,
  asDocumentId,
  asDraftId,
  asOpId,
  createDocument,
  createParagraph,
  documentText,
} from '@contribution/core';
import type { BlockId, ContributionDocument, Mark, MediaId } from '@contribution/core';
import { MetricsPanel } from './Metrics.js';
import { validatePolicy } from '@contribution/core';
import type { PolicyViolation, RequiredFieldKind } from '@contribution/core';

/** Violations are value objects; identity churn would re-render for nothing. */
function sameViolations(a: readonly PolicyViolation[], b: readonly PolicyViolation[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((violation, index) => {
    const other = b[index]!;
    return (
      violation.code === other.code &&
      violation.message === other.message &&
      violation.blocking === other.blocking
    );
  });
}
import { useEditorSlice, useRenderCount } from '@contribution/react';
import { SyncPanel } from './SyncPanel.js';
import { CommunityPanel } from './CommunityPanel.js';
import { MediaPanel } from './MediaPanel.js';
import { Publish } from './Publish.js';
import { installBenchHook } from './bench-hook.js';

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
 * Stable per-installation id, used for attribution only.
 *
 * NOT part of operation id generation. It was, and that was a data-corruption
 * bug: `clientId` persists across reloads but the per-session counter resets to
 * zero, so every session emitted `client-xxx-1, -2, -3…` and a server that
 * deduplicates by `opId` — which is the whole idempotency mechanism — discarded
 * every post-refresh operation as a replay. Measured: text typed after a reload
 * never reached the server, under a "synced" badge.
 */
const CLIENT_ID = asClientId(
  localStorage.getItem('contribution.clientId') ??
    (() => {
      const id = `client-${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem('contribution.clientId', id);
      return id;
    })(),
);

/** Collision-proof across sessions, tabs, and devices. */
const newOpId = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${CLIENT_ID}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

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
  readonly compare: () => { client: string; server: string };
  readonly simulateRemoteEdit: () => void;
  readonly resolveConflict: () => void;
  readonly recommendations: RecommendationScheduler;
  readonly uploads: UploadManager;
  readonly mediaBackend: MockMediaBackend;
  readonly newBlockId: () => BlockId;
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
  /** Read inside the post-paint hook, which closes over the first render. */
  const titleRef = useRef('');
  /** Latest document, published post-paint. NOT React state: storing the
   *  document in state would re-render the whole composer on every keystroke,
   *  which is exactly what this prototype exists to avoid. */
  const documentRef = useRef<ContributionDocument | null>(null);
  const revalidateRef = useRef<() => void>(() => {});
  /** Read by the conflict handler, which is constructed before the editor. */
  const editorRef = useRef<ContributionEditor | null>(null);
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
  const [title, setTitle] = useState('');
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [violations, setViolations] = useState<readonly PolicyViolation[]>([]);
  const [incompleteMedia, setIncompleteMedia] = useState<readonly MediaId[]>([]);
  const [failAt60, setFailAt60] = useState(false);
  const [publishedTo, setPublishedTo] = useState<string | null>(null);

  // Policy validation.
  //
  // Runs post-paint and only publishes to React when the violation list
  // actually CHANGES. Typing a character inside an already-valid draft
  // produces an identical list, so it causes no React work — the render-count
  // assertion in the e2e suite would catch it if it did.
  const selectedPolicy = wiring?.recommendations.getState().selected?.policy ?? null;
  useEffect(() => {
    const uploads = wiring?.uploads;
    if (!uploads) return;
    const publish = () => {
      const blocking = [...uploads.sessions.values()]
        .filter((session) => blocksPublish(session.state))
        // The document references the upload id: see the note on attach().
        .map((session) => session.uploadId as unknown as MediaId);
      setIncompleteMedia((previous) =>
        previous.length === blocking.length && previous.every((id, i) => id === blocking[i])
          ? previous
          : blocking,
      );
    };
    publish();
    return uploads.subscribe(publish);
  }, [wiring]);

  useEffect(() => {
    titleRef.current = title;
    const run = () => {
      const doc = documentRef.current;
      const scheduler = wiring?.recommendations;
      const selected = scheduler?.getState().selected ?? null;
      if (!doc || !selected) {
        setViolations((previous) => (previous.length === 0 ? previous : []));
        return;
      }
      const next = validatePolicy(doc, selected.policy, {
        title: title.trim() === '' ? null : title,
        fieldValues: fieldValues as Readonly<Partial<Record<RequiredFieldKind, string>>>,
        incompleteMediaIds: incompleteMedia,
        mediaSizes: {},
      });
      setViolations((previous) => (sameViolations(previous, next) ? previous : next));
    };
    revalidateRef.current = run;
    run();
    // Selection lives in the scheduler, not React, so subscribe for it.
    return wiring?.recommendations.subscribe(run);
  }, [wiring, title, fieldValues, selectedPolicy, incompleteMedia]);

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
    const transport = new MockTransport({
      server,
      profile: PROFILES.online,
      // OFF by default. Strict version checking false-conflicts on a mixed
      // batch after a lost acknowledgement — see MockTransport.setCheckVersion.
      // The Failure Lab turns it on deliberately to exercise the conflict path.
      checkVersion: false,
    });
    const sync = new SyncEngine({
      transport,
      clientId: CLIENT_ID,
      now: () => Date.now(),
      schedule: (delayMs, callback) => {
        const handle = window.setTimeout(callback, delayMs);
        return () => window.clearTimeout(handle);
      },
      // Actually mark them. This was `void opIds; void serverVersion;` under a
      // comment claiming otherwise — so nothing was ever acknowledged, every
      // reload re-pushed the entire log, and the acked flag could not protect
      // anything from pruning.
      onError: (error) => console.error('[sync]', error),
      onConflict: () => {
        // "Server wins with a local backup" — the backup half was documented
        // since Milestone 1 and never written, so it was really just
        // "server wins". The engine signals; the document comes from the
        // editor, which is the only thing that holds it.
        const local = editorRef.current?.getDocument();
        if (!local) return;
        void store
          .writeConflictBackup(
            local,
            {
              draftId: DRAFT_ID,
              lifecycle: 'draft',
              updatedAt: Date.now(),
              lastAckedSeq: 0,
              targetCommunityId: null,
            },
            asDraftId(`${DRAFT_ID}-conflict-${Date.now()}`),
          )
          .catch((error: unknown) => console.error('[persistence] backup failed', error));
      },
      onAcked: (opIds) => {
        void store.markAckedIds(opIds).catch((error: unknown) => {
          console.error('[persistence] markAcked failed', error);
        });
      },
    });
    sync.start();

    // Recommendations: debounced, idle-scheduled, abortable. Everything about
    // this is latency-tolerant, and none of it may touch the typing loop.
    const recommendations = new RecommendationScheduler({
      provider: new MockRecommendationProvider(),
      draftId: DRAFT_ID,
      now: () => Date.now(),
      scheduleAfterPaint: (callback) => scheduler.schedule(callback),
      setTimer: (delayMs, callback) => {
        const handle = window.setTimeout(callback, delayMs);
        return () => window.clearTimeout(handle);
      },
      onError: (error) => console.error('[community]', error),
    });

    // Media. The backend fails at 60% by default in the Failure Lab sense --
    // NO_FAILURES here, switched on deliberately by the lab control below.
    const mediaBackend = new MockMediaBackend({
      profile: NO_FAILURES,
      delay: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
    });
    const uploads = new UploadManager({
      backend: mediaBackend,
      // Hashing runs in a Worker, not on the main thread. On a real file that
      // is hundreds of milliseconds of straight-line CPU, and doing it here
      // would freeze input — the exact failure this architecture exists to
      // prevent (docs/MEDIA-PIPELINE.md).
      hasher: new WorkerChunkHasher(
        () =>
          new Worker(new URL('./hash-worker.ts', import.meta.url), {
            type: 'module',
          }),
        8 * 1024,
      ),
      // 8KB, not 256KB: the demo uses small files, and a realistic chunk size
      // would make every upload a single chunk, which cannot demonstrate
      // resume at all.
      chunkSize: 8 * 1024,
      draftId: DRAFT_ID,
      onError: (error) => console.error('[media]', error),
    });

    let sequence = 0;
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
          collector.recordSelection(timing.selectionMs);
          // The whole task, not just the two steps the cost model happened to
          // name. This was dropped, so the stated target had never been
          // measured.
          collector.recordInputTask(timing.taskMs);
        },
        // Runs AFTER paint. This is the seam the hot-path guard protects: the
        // editor knows nothing about IndexedDB, and persistence never sees a
        // keystroke.
        onOperations: (ops, doc) => {
          // Post-paint. O(document) intent derivation happens later still,
          // once the user pauses for 400ms.
          documentRef.current = doc;
          // Dismiss the confirmation once there is something to publish again.
          // Keyed on the document having CONTENT, not merely changing: the
          // clear itself is a document change, and reacting to that would wipe
          // the confirmation in the same frame it appeared.
          if (doc.blocks.some((block) => 'spans' in block && block.spans.length > 0)) {
            setPublishedTo(null);
          }
          recommendations.documentChanged(doc, titleRef.current);
          revalidateRef.current();
          for (const op of ops) {
            const logged = {
              // Globally unique, not per-session sequential. An opId must
              // never repeat across sessions or deduplication turns into
              // silent data loss.
              opId: asOpId(newOpId()),
              clientId: CLIENT_ID,
              seq: 0, // assigned by the store
              baseVersion: doc.version,
              op,
              createdAt: Date.now(),
            };
            // Local durability FIRST, then the network: the local store is
            // canonical and sync is replication (docs/OFFLINE-SYNC.md). The
            // comment used to say this while the calls were the other way
            // round — harmless in practice, since both are synchronous
            // in-memory appends, but the ordering should match the claim.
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
            sync.enqueue(logged);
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

    editorRef.current = editor;
    setWiring({
      editor,
      collector,
      store,
      sync,
      transport,
      // O(document); called from the panel's 250ms poll, never per keystroke.
      compare: () => ({
        client: documentText(editor.getDocument()),
        server: documentText(server.snapshot()),
      }),
      /** Failure Lab: force exactly one version conflict. */
      recommendations,
      uploads,
      mediaBackend,
      newBlockId: (): BlockId => asBlockId(`b${(sequence += 1)}-${Date.now()}`),
      simulateRemoteEdit: () => {
        transport.setCheckVersion(true);
        server.forceVersion(server.version + 1);
      },
      resolveConflict: () => {
        transport.setCheckVersion(false);
        sync.setServerVersion(server.version);
        sync.resolveConflict();
      },
    });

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

        // Baseline is the SNAPSHOT, not the recovered document.
        //
        // `recovered.document` is snapshot + tail already replayed. Using it as
        // the baseline and then resending the tail applies every one of those
        // operations twice — measured as the server holding
        // "OFFLINE OFFLINE" for a client showing "OFFLINE".
        //
        // Snapshot + tail is self-consistent: the server starts where the
        // snapshot starts and receives exactly the operations that took the
        // client from there to here.
        server.setBaseline(recovered.snapshotDocument);
        // And tell the engine where the server now is, or its first send
        // claims version 0 against a snapshot that is not, and false-conflicts.
        sync.setServerVersion(recovered.snapshotDocument.version);

        // The WHOLE tail, not just the unacknowledged part. Resending an
        // operation the server already has is free (that is what opId
        // deduplication is for); failing to resend one it never got loses it.
        sync.restore(recovered.tailOps);
        setRecovery({
          replayedOps: recovered.replayedOpCount,
          pendingOps: recovered.pendingOps.length,
        });
      })
      .catch((error: unknown) => {
        // A draft that will not load must be loud, not silently replaced by an
        // empty one — that is indistinguishable from losing the user's work.
        console.error('[persistence] recovery failed', error);
        // Guarded: without this a torn-down store paints "recovery failed" into
        // a live component after the effect has been cleaned up.
        if (!cancelled) setRecovery({ error: String(error) });
      });

    // The last line of defence for the batching window: on tab hide there may
    // be no next frame, so flush synchronously rather than hoping for one.
    const onHide = () => {
      if (document.visibilityState === 'hidden') store.flush('visibility-change');
    };
    document.addEventListener('visibilitychange', onHide);

    const uninstallBench = installBenchHook(editor, collector);

    return () => {
      cancelled = true;
      uninstallBench();
      editorRef.current = null;
      document.removeEventListener('visibilitychange', onHide);
      cancelAnimationFrame(frameHandle);
      recommendations.dispose();
      uploads.dispose();
      editor.dispose();
      collector.dispose();
      sync.stop();
      store.close();
      scheduler.dispose();
      setWiring(null);
    };
  }, []);

  return (
    /* Two columns on a wide screen: the surface the user types into on the
       left, everything that reacts to it on the right. Stacked below 1100px.
       The split is not only cosmetic — it puts the latency-critical surface and
       the latency-tolerant panels side by side, which is the argument the whole
       prototype is making. */
    <div className="workspace">
      <div className="workspace__main">
        <Toolbar editor={wiring?.editor ?? null} />
        <div
          ref={hostRef}
          className="composer"
          spellCheck
          suppressContentEditableWarning
          // No children, ever. React must not own this subtree.
        />
        <Stats editor={wiring?.editor ?? null} store={wiring?.store ?? null} recovery={recovery} />
      </div>

      <aside className="workspace__side">
      <SyncPanel
        sync={wiring?.sync ?? null}
        transport={wiring?.transport ?? null}
        compare={wiring?.compare ?? null}
        simulateRemoteEdit={wiring?.simulateRemoteEdit ?? null}
        onResolve={wiring?.resolveConflict ?? null}
      />
      <MediaPanel
        manager={wiring?.uploads ?? null}
        failAt60={failAt60}
        onToggleFailAt60={(next) => {
          setFailAt60(next);
          wiring?.mediaBackend.setProfile(
            next
              ? {
                  failAtPercent: 60,
                  failureMode: 'network',
                  chunkLatencyMs: 30,
                  resumeSucceeds: true,
                  seed: 1,
                }
              : NO_FAILURES,
          );
        }}
        onAttach={(file) => {
          if (!wiring) return;
          const uploadId = wiring.uploads.select(file);
          // The block goes in IMMEDIATELY, before a single byte is uploaded:
          // the attachment is part of the contribution as soon as the user
          // attaches it, and publish has to be able to see that it is not
          // ready yet.
          //
          // The document references the UPLOAD id, not the server's media id.
          // That keeps attaching to exactly one operation (and so one undo
          // entry) instead of a second op to rewrite the id on completion.
          // Honest limitation: the reference is only resolvable by a client
          // that holds this upload session, which a real implementation would
          // fix by minting the media id server-side at createUpload.
          wiring.editor.perform({
            kind: 'insertBlock',
            block: {
              id: wiring.newBlockId(),
              type: 'media',
              mediaId: uploadId as unknown as MediaId,
              alt: file.name,
            },
          });
          void wiring.uploads.start(uploadId);
        }}
      />
      <CommunityPanel
        scheduler={wiring?.recommendations ?? null}
        violations={violations}
        title={title}
        onTitleChange={setTitle}
        fieldValues={fieldValues}
        onFieldChange={(kind, value) => setFieldValues((prev) => ({ ...prev, [kind]: value }))}
      />
      <Publish
        publishedTo={publishedTo}
        selected={wiring?.recommendations.getState().selected ?? null}
        violations={violations}
        pendingOps={wiring?.sync.pending().length ?? 0}
        onPublish={async () => {
          if (!wiring) return;
          // Genuinely waits. Publishing is the one place where blocking on the
          // network is right: the contribution is not real until it is
          // durable. Everywhere else in this prototype it would be a bug.
          wiring.store.flush('explicit');
          await waitFor(() => wiring.sync.pending().length === 0, 5000);

          const community = wiring.recommendations.getState().selected?.community.name ?? null;

          // Clear through the OPERATION LOG, not `replaceDocument`. A silent
          // swap never reaches persistence or sync, so the published draft
          // would come back on the next refresh. Insert the new empty
          // paragraph before removing the old blocks, so the document is never
          // momentarily empty.
          const doc = wiring.editor.getDocument();
          const fresh = asBlockId(`b0-${Date.now()}`);
          wiring.editor.applyOperations([
            { type: 'InsertBlock', block: createParagraph(fresh, ''), atIndex: 0 },
            ...doc.blocks.map((block) => ({ type: 'RemoveBlock' as const, blockId: block.id })),
          ]);

          // Everything that belongs to the published draft rather than to the
          // session: title, required fields, attachments, chosen community.
          setTitle('');
          titleRef.current = '';
          setFieldValues({});
          for (const upload of [...wiring.uploads.sessions.keys()]) wiring.uploads.cancel(upload);
          wiring.recommendations.clearSelection();

          // The clear reaches persistence via `onOperations`, which runs AFTER
          // paint, so flushing immediately would flush an empty queue and leave
          // it unsaved — and the published draft would come back on reload.
          await waitFor(() => wiring.store.unsavedCount > 0, 1000);
          wiring.store.flush('explicit');
          await wiring.store.settled();

          // Announced only once the empty draft is DURABLE. "Published" should
          // mean the contribution left and the draft is really gone, not that
          // both were started — this button is the one place in the app where
          // waiting on I/O is the correct behaviour.
          setPublishedTo(community);
        }}
      />
      <MetricsPanel collector={wiring?.collector ?? null} editor={wiring?.editor ?? null} />
      </aside>
    </div>
  );
}

const NO_MARKS: readonly Mark[] = [];

function Toolbar({ editor }: { editor: ContributionEditor | null }) {
  // THREE slices, not the whole snapshot. Typing plain text changes none of
  // them, so this component does not re-render on a keystroke.
  const marks = useEditorSlice(editor, (s) => s.selectionMarks, NO_MARKS, marksEqual);
  const canUndo = useEditorSlice(editor, (s) => s.canUndo, false);
  const canRedo = useEditorSlice(editor, (s) => s.canRedo, false);
  const renders = { current: useRenderCount('toolbar') };

  const run = (intent: InputIntent) => () => editor?.perform(intent);
  const hasMark = (type: 'bold' | 'italic') => marks.some((mark) => mark.type === type);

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
      <button type="button" disabled={!canUndo} onClick={() => editor?.undo()}>
        Undo
      </button>
      <button type="button" disabled={!canRedo} onClick={() => editor?.redo()}>
        Redo
      </button>
      <span
        className="toolbar__renders"
        data-toolbar-renders={renders.current}
        title="Toolbar React renders. Typing plain text must not move this."
      >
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
  // The stats line legitimately DOES change on every keystroke — it shows the
  // character count. It is separated from the toolbar precisely so that its
  // re-render does not drag the toolbar along with it.
  const doc = useEditorSlice(editor, (s) => s.doc, null);
  useRenderCount('stats');
  // Durability changes when IndexedDB commits, which React has no way to
  // observe. Polling is the honest mechanism, and it is off the hot path.
  const [unsaved, setUnsaved] = useState(0);
  useEffect(() => {
    if (!store) return;
    const handle = window.setInterval(() => setUnsaved(store.unsavedCount), 150);
    return () => window.clearInterval(handle);
  }, [store]);

  if (!doc) return null;

  const chars = doc.blocks.reduce(
    (total, block) => total + ('spans' in block ? block.spans.reduce((n, s) => n + s.text.length, 0) : 0),
    0,
  );

  return (
    <p className="panel__note composer__stats">
      {doc.blocks.length} blocks · {chars} chars · v{doc.version}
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


/**
 * Polls a condition to a deadline.
 *
 * Resolves rather than rejects on timeout: a publish that cannot confirm the
 * queue drained still published the operations it had, and reporting failure
 * would be a lie in the other direction. The mock server is in-page, so this
 * only matters when sync is deliberately offline.
 */
function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (predicate() || Date.now() > deadline) resolve();
      else window.setTimeout(tick, 50);
    };
    tick();
  });
}
