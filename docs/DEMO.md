# The 90-Second Demo

```bash
pnpm install
pnpm dev          # http://localhost:5173
```

Every beat below is executed as a test in `apps/web/e2e/demo.spec.ts`, in this
order. "The demo works" is a test result, not a rehearsal that went well once:

```bash
pnpm e2e:demo     # just the demo
pnpm e2e          # all 42 browser tests
```

If a claim here stops being true, that test goes red. That is the point of it.

---

## The script

**0:00 — Someone has something to share.**

Type a couple of sentences. Watch the **`renders:` counter in the toolbar**
while you do it.

> "Typing is the latency-critical path, so React does not own it. The document
> model, the operation log, and the DOM patch are all plain TypeScript. React
> renders the chrome around the editor and subscribes to slices it actually
> needs."

The counter does not move. **Zero React re-renders for plain typing** — asserted,
not asserted-at. Then select some text and hit **Ctrl+B**: now it moves, because
the toolbar genuinely subscribes to selection marks. "Zero" is trivially
satisfiable by subscribing to nothing, so the demo shows both directions.

**0:15 — It is a real editor, not a textarea.**

Enter for a new block, Ctrl+B, undo, redo. Backspace over an emoji — it deletes
the whole emoji, not half a surrogate pair.

> "Nine operations, each invertible, applied by a pure function. Undo is a
> replay of inverses through the same path as typing, not a second
> implementation."

**0:25 — Where does this belong?**

Pause. Community suggestions appear, each with the reason it was suggested.

> "This is the most likely place in the whole app to accidentally put a network
> call on the typing path. Four guards stop it: post-paint, a 400ms debounce, a
> content hash, and an AbortController. A superseded request is *aborted*, not
> ignored — an ignored response is still racing to overwrite fresher results."

Note what it does **not** send: the service receives a bounded
`ContributionIntent` — a truncated summary and topic terms — never the draft.

**0:35 — Satisfy the community's requirements.**

Pick **Kayaking**. A checklist appears; **Publish is disabled** with a reason.
Type a title and watch the requirement clear.

> "Validation is a pure function in `core`, so it produces byte-identical
> results on Web, iOS, and Android. A user must not be blocked on Android and
> allowed on Web. It is pinned by conformance fixtures that a Swift or Kotlin
> client can run against its own implementation."

**0:45 — Add media, and break the network on purpose.**

Tick **fail at 60%**, then attach an image. The upload climbs and dies partway.

**0:55 — And the editor is still completely usable.**

Keep typing. This is the whole thesis, demonstrated at its least convenient
moment.

> "Upload progress is not document state. If it were, every progress tick would
> be an undo entry, an oplog append, and a sync payload — and undo would step
> backwards through upload progress."

Publish stays blocked, and says why.

**1:05 — Resume.**

Click resume. It picks up **where it stopped**, not from zero.

> "Resume is manifest-based, not byte-offset-based. The client asks the server
> which chunk indices it holds and sends only the difference. That survives
> partial writes, out-of-order delivery, and a full client restart — and it
> means the chunks re-sent are exactly the ones the server actually lacked."

**1:15 — Close the tab. Come back.**

Refresh. The draft is still there.

> "Local-first. The IndexedDB operation log is canonical and sync is
> replication, not the other way round. Writes are batched and happen after
> paint — the hot-path guard fails the build if a keystroke touches IndexedDB."

**1:25 — Publish.**

>  "This is the one place in the entire application where blocking on the network
> is the right thing to do. A contribution is not real until it is durable.
> Everywhere else, waiting on I/O is a bug."

The composer empties and stays where it is. The clear runs through the operation
log rather than swapping the document, so it survives a refresh — a draft
cleared silently would come back on the next load. "Published" appears only once
that empty draft is durable, not when the write was merely started.

---

## What to say if asked "what would you do next?"

The honest answer, in order:

1. **Milestone 8 — the benchmark harness.** `pnpm bench` is not built. The
   latency numbers in [PERFORMANCE.md](./PERFORMANCE.md) are real measurements,
   but they are not yet repeatable in CI against a committed baseline, which is
   what would let a regression fail a PR.
2. **Milestone 9 — large-document stress.** The `O(blocks)` structural copy is
   free at demo sizes. Where it stops being free is measured, not guessed.
3. **Multi-candidate IME and real devices.** Basic composition is now tested —
   including through Chromium's real IME — after it turned out to be badly
   broken on phones. What remains untested is candidate selection for Chinese,
   Japanese and Korean, and behaviour on actual hardware, where autocorrect and
   swipe input take paths no emulator reproduces.
4. **Upload error paths.** `manager.ts` is at **60% branch coverage** — the
   happy path and the interrupt/resume path are well covered, the more exotic
   error combinations are not.
5. **A real backend.** The server is a mock in the page. It genuinely applies
   operations and genuinely deduplicates by `opId` — otherwise the idempotency
   test would prove nothing — but nothing leaves the device.

## What this prototype does not claim

- **No CRDT or OT.** Sync is a versioned single-writer operation log with
  `opId` idempotency. Concurrent multi-writer editing is not solved here and is
  not pretended to be — see [OFFLINE-SYNC.md](./OFFLINE-SYNC.md).
- **No shared TypeScript with native clients.** What is shared is the
  *semantics*: the document schema, the operation set, the state machines, and
  the conformance fixtures. Native clients reimplement against those fixtures.
  See [CROSS-PLATFORM.md](./CROSS-PLATFORM.md).
- **Not a ProseMirror replacement.** The editing surface is deliberately small —
  paragraphs, headings, bold/italic/link and media — because the interesting
  problem is the architecture around it, not the breadth of it. A `poll` format
  exists in the model, serializer, renderer and policy layer (it was added to
  *test* the extensibility claim, see [TRADEOFFS.md §17](./TRADEOFFS.md)), but
  there is no UI to insert one.
- **The upload session does not survive a refresh.** The draft does. The `File`
  handle does not reliably persist across browsers, so on recovery an upload
  re-enters `interrupted` with its manifest intact and asks for the file again.
  Pretending otherwise would make the demo look better and be wrong.

---

## Publishing the showcase

The landing page in `site/` and the app are published together to GitHub Pages:

```bash
pnpm pages:build     # site/ + built app → dist-pages/
pnpm pages:preview   # serve it at the REAL subpath, http://localhost:4173/contribution-core/
pnpm pages:deploy    # commit dist-pages/ to gh-pages and push
```

Two things worth knowing.

**The app is deployed, not screenshotted.** It genuinely runs standalone — the
sync server, the recommendation provider and the media backend are all in-page
mocks, and drafts live in IndexedDB. There is no backend to miss.

**The subpath is the risky part, so it is tested rather than assumed.** A Pages
deploy serves from `/<repo>/`, which breaks absolute asset URLs and the upload
Worker's `new URL(..., import.meta.url)` — neither of which any dev-server test
would notice. The whole e2e suite can be pointed at the built bundle:

```bash
pnpm pages:build
node scripts/serve-pages.mjs &
cd apps/web && E2E_BASE_URL="http://localhost:4173/contribution-core/app/" npx playwright test
```

All 42 tests pass against the production bundle at the subpath, including the
Worker-hashed resumable upload and the full 90-second demo.

**Deployment is a manual branch push, not a workflow.** This repository's token
lacks the `workflow` scope, so `.github/workflows/` is excluded locally and any
push containing one is rejected. `pages:deploy` writes to `gh-pages` through a
git worktree instead, which needs no special scope and keeps the deploy out of
the working branch entirely.
