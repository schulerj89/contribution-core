# Contribution Core — Architecture Plan

> Status: **Milestone 12 of 14.** Built: the pure core (§4), the browser editor
> and hot path (§2), the measurement and benchmark harness (§10), draft
> persistence and the offline sync queue (§5), media (§7), community and policy
> (§6), publish, React bindings, and the boundary enforcement (§1). Remaining:
> large-document stress (9) and the Failure Lab consolidation (12).
>
> **The sync backend is a mock in the page**, with no initial-document
> negotiation, and there is no real server anywhere.
>
> Three claims in this document were tested and turned out false; each is
> corrected in place rather than deleted, with what actually happened recorded
> next to it — the 4ms P50 target (§10), "adding a format touches two files"
> (TRADEOFFS §17), and total ownership of the DOM mutation (§2, and the
> hot-path shapes below). Everything still described in the future tense is not
> built, and no number appears in this repo that was not produced by a run.

---

## 0. The problem this prototype is actually about

The obvious framing is "build a text editor." That framing produces the wrong
architecture. The real journey is:

```
human has something to share
  → compose
  → understand where it belongs
  → satisfy that community's requirements
  → add text/media
  → survive offline and failure
  → publish reliably
```

Only the second step is an editor. The rest is a **distributed system with a
cursor in it**. Four of the seven steps can fail independently of each other,
and three of them involve a network the user does not control.

So the architecture is organized around one question:

> **What is allowed to happen between a keystroke and the pixel?**

Answer: the document mutation, the DOM patch, and nothing else. Every other
concern in the list above — where it belongs, what the community requires,
whether it saved, whether the video uploaded — is real work that must happen,
must be observable, and must be **provably off the typing path**.

That constraint is the spine of every decision below.

---

## 1. Module and package boundaries

A pnpm workspace. The boundary is a package, not a folder, because a package
boundary is enforceable — `hoist=false` in `.npmrc` means a package can only
import what it declares, and `scripts/check-boundaries.mjs` fails CI if the
dependency direction is violated.

```
apps/
  web                     @contribution/web         React shell, HUD, Failure Lab

packages/
  core                    @contribution/core        pure TS. zero dependencies.
  dom                     @contribution/dom         input adapter + DOM renderer
  persistence             @contribution/persistence IndexedDB drafts + op log
  sync                    @contribution/sync        queue, replay, mock transport
  media                   @contribution/media       resumable chunked upload FSM
  community               @contribution/community   intent → candidates, policy
  react                   @contribution/react       React bindings (peer dep)
  perf                    @contribution/perf        instrumentation + benchmarks
```

### The dependency rule

```
                        ┌──────────────────┐
                        │   apps/web       │  React. May import everything.
                        └────────┬─────────┘
                                 ▼
                        ┌──────────────────┐
                        │     react        │  Bindings. May import core + dom.
                        └────────┬─────────┘  React itself is a PEER dep, so
                                 │             nothing below ever sees it.
             ┌────────────┬──────┴───┬────────────┬───────────┐
             ▼            ▼          ▼            ▼           ▼
           dom      persistence    sync        media      community
             └────────────┴──────┬───┴────────────┴───────────┘
                                 ▼
                         ┌──────────────┐
                         │     core     │  imports nothing. not even perf.
                         └──────────────┘
```

Enforced invariants:

1. **`core` has zero runtime dependencies** — no React, no DOM types, no
   `window`, no `IndexedDB`, no `fetch`, no timers it does not own. It compiles
   under `lib: ["ES2022"]` with no `DOM` lib. If someone types `document.` in
   core, it does not compile. That is the point.
2. **Peers may not import peers.** `sync` does not import `persistence`;
   `media` does not import `community`. Composition happens in `apps/web`, which
   is the only place that knows the whole system exists.
3. **Nothing imports `web`.**
4. **`perf` is a leaf that `core` does not depend on.** Instrumentation is
   injected into core as an optional callback, never imported by it. A core that
   imports its own profiler cannot be benchmarked honestly, and cannot be
   embedded by a host that has its own telemetry.

Why this shape: it is the same decomposition a Swift or Kotlin client would use.
`core` is the part with a specification (§8); the other six are platform-native
implementations of contracts. The boundary is where the spec stops and the
platform starts.

---

## 2. The hot path: input → paint

Full detail in **[docs/HOT-PATH.md](./HOT-PATH.md)**. The shape:

Two shapes, since Milestone 14. **Plain text is performed by the browser** and
reconciled afterwards; everything structural is still ours. The split exists
because owning plain text means restoring the caret on every keystroke, and that
desyncs iOS Safari's editing state (TRADEOFFS §2).

Structural input — a block split, a mark, a paste:

```
beforeinput (native listener, capture phase, non-passive)
  │  t0 = performance.now()
  ├─ preventDefault()                      we own the mutation, not the browser
  ├─ InputAdapter: DOM intent → Operation  pure, allocation-light
  ├─ core.apply(doc, op)                   structural sharing, O(block)
  ├─ DomRenderer.patch(prevDoc, nextDoc)   touches only changed blocks
  ├─ selection restore                     explicit, from core's Selection
  └─ metrics.mark(t0)                      ring buffer write, no allocation
```

Plain text — insert or delete inside one block:

```
beforeinput
  │  no preventDefault: the browser inserts, and draws it
input
  │  t0 = performance.now()
  ├─ reconcileFromDom()                    prefix/suffix diff, one block
  ├─ core.apply(doc, op)                   the derived operation
  ├─ (no patch, no selection restore)      the browser already did both
  └─ metrics.mark(t0)
  ▼
PAINT   ← everything above is one synchronous task, and it ends here
  ▼
─────────────── frame boundary ─────────────────────────────────────
  ▼
scheduler flush (rAF → post-message, i.e. after paint)
  ├─ notify React subscribers   (coalesced; React re-renders chrome, not text)
  ├─ persistence.enqueue(op)    (batched, idle)
  ├─ sync.enqueue(op)           (batched, idle)
  ├─ community.maybeRefresh()   (debounced ~400ms, idle, abortable)
  └─ metrics.flush()            (idle)
```

**React is not in the top half of that diagram.** Not because React is slow —
measurement at Milestone 7 showed React reconciling a 92K-character document for
a one-character change in ~1ms p99, the same order as our own patcher, so the
speed argument does not hold (TRADEOFFS §3). It is because React's *scheduling*
is a policy we do not control at 100 WPM, and because caret restoration must be
sequenced against the mutation in the same task. React owns the toolbar, the community panel, the HUD, the media
tray, the publish flow: everything where a 16ms response is fine and developer
velocity matters more.

The editable surface is a `<div contenteditable>` that React mounts once and
then never re-renders. Its children are owned by `DomRenderer`. To React it is
an empty div with a ref and a permanently-stable element identity.

### What is explicitly banned from the top half

networking · persistence · analytics · recommendations · AI · serialization ·
media processing · `JSON.stringify` · `structuredClone` of the document ·
regex over full document text · any `O(document)` traversal.

§9 describes how this ban is tested rather than trusted.

---

## 3. What React owns vs. what stays outside React

| Concern | Owner | Why |
| --- | --- | --- |
| Character insert/delete, marks, splits | `core` + `dom` | Latency budget is per-keystroke |
| Caret/selection painting | `dom` | Must be restored in the same task as the mutation |
| Editable DOM subtree | `dom` | React reconciliation is the wrong tool for a 100K-char text node set |
| Toolbar, mark active-state | React | ~1 update per keystroke, coalesced; cheap |
| Community panel, policy checklist | React | Async, debounced, off-path |
| Media tray, upload progress | React | Progress ticks are throttled to ~10Hz |
| Sync/offline status | React | State machine transitions, not keystrokes |
| Performance HUD, Failure Lab | React | Diagnostics |
| Publish flow | React | One-shot |

The bridge is a subscription, not a prop tree: `editor.subscribeTo(selector, cb)`
with `useSyncExternalStore`, so React re-renders only components whose *derived
slice* changed. Typing a character changes the document but leaves
`selectionMarks` identical, so the toolbar does not re-render.

**Built and measured at Milestone 7.** Typing 20 characters causes **zero**
toolbar re-renders, asserted in a real browser against a render counter the
component publishes. The opposite direction is asserted too — moving out of
bold text re-renders it — because "zero re-renders" is otherwise trivially
satisfiable by subscribing to nothing.

---

## 4. Document and operation model

Full detail in **[docs/DOCUMENT-MODEL.md](./DOCUMENT-MODEL.md)**. Summary:

```ts
Document = { id, blocks: Block[], version: number }
Block    = Paragraph | Heading | Media          // flat array, not a deep tree
Paragraph = { id, type: 'paragraph', spans: Span[] }
Span      = { text: string, marks: Mark[] }     // marks: bold | italic | link
Position = { blockId: BlockId, offset: number } // offset is block-local
```

Three decisions worth defending:

- **Flat block list, not a nested tree.** Long-form contributions are a
  sequence of blocks; nesting buys expressiveness we do not need and costs a
  tree walk on every position resolution. A block list makes "find the block for
  this position" a flat `O(blocks)` scan — see the measured cost model in
  [HOT-PATH.md](./HOT-PATH.md), and the index-map option deferred until
  Milestone 9 says it is needed.
- **Block-local offsets.** A document-global character offset would make every
  keystroke in a 100K-char document an `O(n)` rescan to locate the block. Local
  offsets keep the cost proportional to the *edited block*, which is what the
  latency target actually requires. This is the single most important data
  modeling decision in the prototype.
- **Operations are data, not closures.** Every mutation is a serializable
  struct:

  ```ts
  InsertText | DeleteText | SplitBlock | MergeBlock
  | AddMark | RemoveMark | SetBlockType | InsertBlock | RemoveBlock
  ```

  `apply(doc, op) -> { doc, inverse: Operation[] }`. Because operations are data, the same
  values are the undo stack, the persistence log, the sync payload, and the
  replay fixture for tests. One representation, four uses — that is what makes
  offline replay and cross-platform contracts tractable at all.

Undo/redo is inversion, not snapshots: `apply` returns the inverse alongside the
new document. Consecutive same-block text inserts coalesce into one undo entry
(time + adjacency window) so undo feels like words, not characters.

---

## 5. Offline persistence and sync

Full detail in **[docs/OFFLINE-SYNC.md](./OFFLINE-SYNC.md)**.

```
edit → local canonical state (synchronous, authoritative)
     → append to op log
     → IndexedDB (batched, off-path)
     → sync queue → transport → server ack → prune log
```

The local document is **canonical**. The network is a replication detail. The
editor never awaits a promise to show a character, and there is no state in
which the UI is ahead of the local store.

Sync state machine: `offline | idle | queued | sending | retrying | conflict`.
Each op carries `{ opId, clientId, seq, baseVersion }`. The server acks by
`opId`; acked ops are pruned from the log; unacked ops replay on reconnect.
Retries are exponential backoff with jitter, and the queue is idempotent by
`opId` so a replayed-but-actually-delivered op is a no-op server-side.

**Honest scope:** this is a **versioned single-writer operation log**, not OT and
not a CRDT. It gives correct offline editing, refresh recovery, queued replay,
and acknowledgement — which is the demo. It does **not** give correct concurrent
multi-writer merge. If the server reports a `baseVersion` conflict, the
prototype surfaces a conflict state and takes server-wins-with-local-backup.
Building real OT/CRDT here would be a month of work whose failure modes we
could not honestly test in a prototype, and claiming it without building it is
worse than not having it. Documented as a known limit, not hidden.

---

## 6. Community context and recommendations

Full detail in **[docs/COMMUNITY.md](./COMMUNITY.md)**. Three contracts:

```ts
ContributionIntent          // derived summary of the draft — never the raw doc
CommunityCandidate          // { community, score, reasons[] } — reasons required
CommunityContributionPolicy // allowed formats, required fields, media caps, rules
```

`ContributionIntent` is deliberately a *summary* (length, formats used, whether
media is present, extracted topic terms), computed on idle, not the document
itself. That keeps the recommendation surface from becoming a second consumer of
the hot path, and it is also the honest shape for a privacy-sensitive feature.

Recommendation runs debounced on idle, is `AbortSignal`-cancellable, and its
results land through the same subscription bridge as everything else. If it
takes 900ms, typing does not notice. The Failure Lab can force it to take 5s or
fail outright, and typing still must not notice — that is an assertion, not a
hope.

Policy validation is pure and lives in `core` (it is a document→violations
function, and it must produce identical results on iOS and Android). Policy
*fetching* lives in `community`. That split is the general pattern: **decisions
in core, I/O outside.**

We are demonstrating the client architecture around recommendations. We are not
pretending to reproduce a production ranking model; the provider is mocked and
deterministic so tests can assert on it.

---

## 7. Media pipeline

Full detail in **[docs/MEDIA-PIPELINE.md](./MEDIA-PIPELINE.md)**.

```
idle → selected → previewing → chunking → uploading(n/N)
                                   │
                          network fails at ~60%
                                   ▼
                              interrupted ──(reconnect)──> resuming
                                   │                           │
                                   └──────────> uploading(n/N) ┘ → finalizing → complete
                                                                              → failed
```

Resumability is a **manifest**, not a byte offset: the file is split into fixed
chunks, each with an index and hash; on resume the client asks the server which
chunk indices it already holds and sends only the difference. That survives
partial chunk writes, out-of-order delivery, and a client restart — a naive
"resume from byte N" does not.

The media block enters the document immediately with a local object-URL preview
and an `uploadId`. **Upload state is not document state.** The document holds a
reference; upload progress lives in the media store. If they were the same
thing, every progress tick at 60fps would be a document mutation, a log entry,
and a sync payload — for a value that is pure UI. Keeping them separate is what
lets the editor stay fully usable while a 200MB video is mid-flight, which is
the point of the demo.

---

## 8. Contribution formats (extensibility)

A format is a platform-neutral capability descriptor plus pure functions:

```ts
interface ContributionFormat {
  type: string                                  // 'text' | 'image' | 'video' | 'link' | 'poll' | …
  createBlock(init): Block                      // pure
  validate(block, policy): PolicyViolation[]    // pure
  serialize(block): unknown                     // pure
  deserialize(raw): Block                       // pure
}
```

Renderers are registered *separately*, per platform, and are not part of the
format contract:

```ts
// packages/dom
registerRenderer('poll', (block, el) => …)   // web
// a Swift client registers a SwiftUI view for 'poll' against the same contract
```

This is the split the cross-platform story depends on: **semantics are shared,
rendering is native.**

Milestone 10 added `poll` for real and the "only two files" prediction was
**wrong — it cost five**, because `Block` is a closed union and the compiler
requires every dispatch site to handle the new case. The parts of the claim that
survived are the ones that mattered: the operation set, the sync engine, the
persistence layer and the composer shell were all untouched. The measured
breakdown, and why the exhaustiveness is worth more than the file count, is in
[TRADEOFFS.md §17](./TRADEOFFS.md).

---

## 9. Cross-platform semantic contracts

Full detail in **[docs/CROSS-PLATFORM.md](./CROSS-PLATFORM.md)**. We implement
Web only. The deliverable is a written specification of what **must behave
identically** on React/TS, Swift, and Kotlin, and what is deliberately free to
differ.

| Must be identical | May be platform-native |
| --- | --- |
| Document schema and serialized wire format | In-memory representation |
| Operation semantics and inverse for each op | How ops are constructed from input |
| Undo coalescing rules (window, adjacency) | Gesture/keyboard bindings |
| Draft lifecycle states and transitions | Storage engine (IndexedDB / CoreData / Room) |
| Sync state machine + retry/idempotency rules | Transport, threading model |
| Media upload FSM + chunk manifest protocol | Background-transfer mechanism |
| Policy validation results for a given doc+policy | Presentation of violations |
| `ContributionIntent` derivation | Debounce implementation |

The mechanism for keeping these honest is **shared JSON conformance fixtures**:
`packages/core/fixtures/*.json` contain `{ document, operations[], expected }`
triples. The TS test suite runs them. A Swift or Kotlin client would run the
same files. Divergence becomes a failing test in whichever client drifted,
rather than a bug report from a user six months later.

To be explicit about what we are *not* claiming: the TypeScript source is not
meant to be shared with native clients. Shared behavior, native implementations,
shared test vectors.

---

## 10. Performance measurement strategy

Full detail in **[docs/PERFORMANCE.md](./PERFORMANCE.md)**. This section matters
more than any target number, because a target without a credible measurement is
marketing.

Instrumented:

```
input → next paint   (primary)
operation apply duration
DOM patch duration
React commit count + duration
long tasks (PerformanceObserver 'longtask')
JS heap (where exposed)
document size (chars, blocks)
pending sync ops / pending upload chunks
```

**How input→paint is measured, and its limits.** Two independent methods,
because each is wrong in a different way:

1. **rAF + post-message probe.** At `beforeinput` we take `performance.now()`;
   we then `requestAnimationFrame(() => postMessage(...))` and take the second
   timestamp in the message handler, which runs after the frame is composited.
   Sub-millisecond resolution, but it measures *"handler start → first task
   after the next frame,"* which is an **estimate** of presentation, biased
   slightly high. It is not the true photon time.
2. **Event Timing API** (`PerformanceObserver({ type: 'event' })`), which gives
   browser-reported input latency including presentation — the ground truth —
   but **rounds duration to 8ms**, which is far too coarse to resolve a 4ms
   target.

So: method 1 for the distribution and for detecting regressions, method 2 as a
coarse sanity check that method 1 is not lying. The HUD shows both. Neither is
"the real number"; the honest claim is that they bracket it. Any result reported
in this repo will state which method produced it.

Prototype **targets**, revised at Milestone 4 once measurement existed:

```
Input task (apply + patch + selection)   P99 < 2 ms      ← the part we control
input→paint (method A)                   P50 < 1 frame + 2 ms
                                         P99 < 2 frames
```

The original targets — `P50 < 4ms`, `P95 < 8ms`, `P99 < 16ms` — were a
specification error, not an ambition. On a 60Hz display an input arriving at a
random point in the frame waits ~8.3ms for the next composite, so a 4ms P50
input→paint is unachievable by any editor. Measured results and the full
reasoning are in [PERFORMANCE.md](./PERFORMANCE.md); the short version is that
our own work measures ~0.5ms and the rest is frame quantization.

Budgets are stated in **frames** rather than milliseconds so they stay
meaningful on 120Hz hardware, where a fixed 16ms figure would flatter a bad
result.

These are targets on a specific machine, browser, and document size. A P99 on a
1K-char document and a P99 on a 100K-char document are different claims, so
every reported number is tagged with its scenario. Benchmarks export JSON to
`bench/results/` so two commits can be compared numerically rather than by
recollection.

---

## 11. Testing and load strategy

Full detail in **[docs/TESTING.md](./TESTING.md)**.

- **Unit** (Vitest) — every operation, every state machine transition.
- **Property-based** — the invariants that catch what examples miss:
  `apply(inverse(op))` restores the exact prior document; any op sequence
  replayed from empty yields the same document; serialize→deserialize is
  identity; undo/redo to arbitrary depth returns to a visited state.
- **Conformance fixtures** — the JSON vectors from §9, runnable by other clients.
- **Browser** (Playwright) — real typing today; real IndexedDB, refresh-recovery,
  forced offline, and media interruption arrive with M5–M11.
- **Hot-path guard tests** — the ban list in §2, mechanically enforced: spy on
  `fetch`/IndexedDB/`JSON.stringify`, dispatch a keystroke, assert zero calls
  before paint. This turns "we keep networking off the typing path" from a
  design intention into a test that fails when someone breaks it.
- **Mutation verification** — before trusting a test that guards something
  important, break the implementation and confirm it goes red. This has caught
  more than coverage has, including two suites that were green at 100% coverage
  while the bug they were meant to catch was live.
- **React render accounting** *(M7)* — assert that N keystrokes cause a bounded
  number of commits, and that the toolbar does not re-render on plain text entry.
- **Benchmarks** *(M8)* — deterministic, seeded, repeatable; JSON output; run on
  the scenario matrix (1K/10K/50K/100K chars × insert/paste/format/undo bursts).

Load testing here means *document* and *failure* load, not server RPS: large
documents, burst input, CPU contention, and the network state matrix
(online / high-latency / intermittent / offline).

---

## 12. Milestones

| # | Milestone | Exit criteria | Status |
| --- | --- | --- | --- |
| 1 | Architecture docs + repo structure | Workspace builds, typechecks, boundary check passes, contracts written | ✅ |
| 2 | Pure TS core | Ops + undo/redo + property tests green, zero deps verified | ✅ |
| 3 | Minimal browser editor | Typing works in a real browser; patch provably touches only changed blocks | ✅ |
| 4 | Input→paint instrumentation | Both measurement methods live, JSON export | ✅ |
| 5 | IndexedDB drafts | Refresh recovers draft; writes provably off hot path | ✅ |
| 6 | Offline queue + mock sync | Offline edit → reconnect → replay → ack | ✅ |
| 7 | React shell + subscriptions | Render accounting proves toolbar doesn't re-render on typing | ✅ |
| 8 | Perf HUD + benchmark harness | `pnpm bench` produces comparable JSON; `--compare` gates regressions | ✅ |
| 9 | **Large-document stress** | **100K-char scenario runs; results recorded honestly, pass or fail** | ← next |
| 10 | Community policies + recommendations | Debounced, abortable; `poll` format added — cost 5 files, not 2 (§17) | ✅ |
| 11 | Resumable media | 60% → fail → editable → reconnect → resume | ✅ |
| 12 | Failure Lab | All failure scenarios toggleable and repeatable | |
| 13 | Docs + demo polish | 90-second demo runs end to end — as a test (`pnpm e2e:demo`) | ✅ |
| 14 | Browser-owned text input | Typing works on iOS; text ops derived from the DOM, structure still authored | ✅ |

### Why persistence moved from 8 to 5

Reordered after Milestone 4, on evidence rather than preference.

The original order front-loaded performance work: React subscriptions, HUD, and
stress testing before persistence. Two things changed that:

1. **The performance question is largely answered.** Milestone 4 measured
   `apply()` and the DOM patch at or near timer resolution, and the whole
   synchronous input task under 1ms at 50K characters
   ([PERFORMANCE.md](./PERFORMANCE.md)). The remaining perf work — render
   accounting, the HUD, stress scenarios — sharpens a picture that is already
   in focus. It is no longer the biggest unknown.
2. **The editor is unusable without persistence.** Everything typed is lost on
   refresh. A composer you cannot close the tab on is a demo, not a tool, and
   the offline-first claim in §5 is completely unexercised.

Persistence and the offline queue are also one story — an operation log written
to IndexedDB and then drained to a transport — so building them together avoids
designing the log twice.

**What this defers, and the risk of deferring it.** Render accounting (now 7) is
the test that would prove the React-bypass in §3 earns its complexity. Until it
runs, that remains a justified-by-reasoning decision rather than a
justified-by-data one, and §13.5 stays open. The toolbar render counter visible
in the app is the interim signal.

---

## 13. Risks and tradeoffs

Full detail in **[docs/TRADEOFFS.md](./TRADEOFFS.md)**. The ones that could
actually sink this:

1. **Custom editor instead of ProseMirroLexical.** We are deliberately
   rebuilding a small slice of a solved problem. Justified *only* because the
   prototype's purpose is to expose the latency and architecture decisions that
   a library would hide. The cost is real and compounding: IME composition,
   Android soft keyboards, accessibility, paste sanitization, RTL, and browser
   selection quirks are where editors actually die. Scope is capped hard at
   paragraphs/headings/bold/italic/links/media, and the recommendation for
   production is stated plainly in TRADEOFFS.md rather than left implied.
2. **`contenteditable`, with `preventDefault` on STRUCTURAL input only.** Block
   splits, marks and paste are ours; plain text and in-block deletion belong to
   the browser and are reconciled from the DOM afterwards. The original design
   prevented everything, which was more deterministic and did not work on iOS —
   restoring the caret inside a prevented `beforeinput` desyncs Safari. The
   guarantee is now conditional: we author structural operations and *derive*
   text ones. Stated in full in TRADEOFFS §2.
3. **Measurement fidelity.** We cannot measure true photon latency from JS. §10
   is written to bound the claim rather than overstate it. The risk is that a
   reader treats the estimate as ground truth; the mitigation is that every
   number ships with its method.
4. **No OT/CRDT.** Correct for single-writer offline; incorrect for concurrent
   multi-writer. Stated in §5 and surfaced in the UI as a conflict state rather
   than silently resolved.
5. **Bypassing React for the editable surface** is a real cost: two rendering
   systems in one app, and a boundary where bugs live. Mitigated by making the
   boundary a single component with one ref and no shared mutable state — and it
   is worth restating that this is a *targeted* exception, not a claim that
   React is unsuitable for the app.
6. **`O(blocks)` array clone per keystroke.** Structural sharing clones the block
   array (references only) on each edit. At ~1K blocks this is negligible; it is
   not free at 50K blocks. If Milestone 9 shows it in the P99, the fix is a
   chunked/persistent list — deferred until the benchmark says so, and recorded
   here so the ceiling is known rather than discovered.

---

## Reading order

`HOT-PATH` → `DOCUMENT-MODEL` → `PERFORMANCE` are the ones that carry the thesis.
`OFFLINE-SYNC`, `MEDIA-PIPELINE`, `COMMUNITY` are the failure-resilience story.
`CROSS-PLATFORM` and `TRADEOFFS` are where the claims get bounded.
