# Contribution Core

An architecture prototype for a contribution composer — the journey from
*"I have something to share"* to *published*, including the parts that are not
an editor.

> **[Live demo →](https://schulerj89.github.io/contribution-core/)** — the whole
> thing runs in the browser; the server is a mock that lives in the page.
>
> **12 of 14 milestones complete.** Remaining: large-document stress (9) and
> the Failure Lab consolidation (12).
>
> The whole journey works end to end — compose, format, find a community,
> satisfy its rules, attach media, survive a broken network and a refresh,
> publish. The 90-second demo in [DEMO.md](docs/DEMO.md) is executed as a test,
> so "the demo works" is a result rather than a rehearsal: `pnpm e2e:demo`.
>
> Underneath: a pure TypeScript core (document model, nine invertible
> operations, coalescing undo, policy validation, intent derivation), a DOM
> layer that patches only the blocks that changed, an IndexedDB operation log,
> a sync engine, a resumable chunked upload pipeline, and React bindings.
> Covered by **531 unit and property tests, 22 cross-platform conformance
> fixtures, and 42 real-browser end-to-end tests.**
>
> Latency is measured with both methods live and JSON export. First results in
> [PERFORMANCE.md](docs/PERFORMANCE.md): `apply()` and the DOM patch are at or
> near timer resolution even at 50K characters, and the original input→paint
> targets turned out to be a specification error — a 4ms P50 is not achievable
> on a 60Hz display by any editor, because waiting for the next vsync alone
> averages ~8ms. Targets revised accordingly.
>
> Three claims made earlier in this project were tested and turned out **false
> or incomplete**, and all three are documented as such rather than quietly
> dropped: "adding a format touches two files" (it cost five —
> [TRADEOFFS §17](docs/TRADEOFFS.md)); the 4ms P50 target above; and Milestone
> 4's "our own work is not the problem", which was measuring two of the three
> things a keystroke does.

## Can you use it?

Yes — the whole journey, end to end. Every row below is verified in a real
browser, not asserted:

| | |
| --- | --- |
| type, paste, format, split blocks, undo/redo | ✅ works |
| select-all → delete → keep typing | ✅ works |
| **survives a refresh** | ✅ **works** |
| offline edit → reconnect → replay | ✅ works (against a mock server in-page) |
| syncs to a real backend | ❌ no server exists; transport is mocked |
| attach media | ✅ works (chunked + resumable, against an in-page mock) |
| pick a community / see its rules | ✅ works (recommendations are a deterministic in-page mock) |
| publish | ✅ works (blocks on policy + incomplete uploads, then clears the draft) |
| **type on a phone** | ✅ works (took four rounds and changed the architecture) |

Drafts are stored locally in IndexedDB and recovered on load, and edits made
offline queue up and replay on reconnect — including the case where the
acknowledgement is lost and the operation is resent, which must not duplicate
your text.

**There is no real backend.** The server is a mock that lives in the page. It
genuinely applies operations and genuinely deduplicates by `opId` — otherwise
the idempotency test would prove nothing — but nothing leaves the device.

Writes are batched, so an abrupt close can lose up to the last 500ms or 64
operations: a bound that is stated, tested, and shown in the UI as an unsaved
count.

**Mobile took four rounds and found five real bugs**, three of which affected
desktop too — a missing reconcile after autocorrect, spaces collapsing on screen,
an editor sized in `vh` that a soft keyboard covered, and iOS zooming on a
sub-16px font. The fourth round changed the architecture: **the browser now
performs plain text input** and the model is reconciled from the DOM, because
owning the caret desyncs iOS Safari. Structure is still ours.
See [TRADEOFFS §2](docs/TRADEOFFS.md).

Still untested: **multi-candidate IME** (selecting among Chinese, Japanese or
Korean candidates), and **word-delete** (Ctrl+Backspace), which is handed to the
browser and falls outside the operation log.

```bash
pnpm install && pnpm dev     # http://localhost:5173 — type in the composer
pnpm e2e:demo                # or watch the 90-second demo run itself
```

## The thesis

React should own the application UI. React should not automatically own the
latency-sensitive typing loop.

More precisely, the architecture is organized around one question: **what is
allowed to happen between a keystroke and the pixel?** The answer is the
document mutation, the DOM patch, and nothing else. Persistence, sync,
recommendations, media, and analytics are all real work that must happen — and
must be provably somewhere else.

## Structure

```
apps/web                  React shell: composer chrome, community + media panels,
                          publish, metrics (full HUD and Failure Lab: M8, M12)
packages/core             pure TS domain — zero dependencies, no DOM, no clock
packages/dom              input adapter + DOM renderer (owns the editable subtree)
packages/persistence      IndexedDB drafts + operation log
packages/sync             sync state machine, idempotent queue, mock transport
packages/media            resumable chunked upload state machine
packages/community        recommendation contract + policy fetching
packages/react            React bindings — mount, and subscribe to slices
packages/perf             instrumentation + benchmark harness
docs/                     the architecture
scripts/                  boundary enforcement
```

The dependency direction is enforced, not documented:
`pnpm run check:boundaries` fails the build if `core` grows a dependency, if a
peer package imports a peer, or if `core` references a platform global.

## Docs

| Document | What it covers |
| --- | --- |
| [DEMO.md](docs/DEMO.md) | The 90-second walkthrough — and it runs as a test |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | The plan. Start here. |
| [HOT-PATH.md](docs/HOT-PATH.md) | Input → paint, and what is banned from it |
| [DOCUMENT-MODEL.md](docs/DOCUMENT-MODEL.md) | Schema, operations, undo, invariants |
| [OFFLINE-SYNC.md](docs/OFFLINE-SYNC.md) | Drafts, op log, replay, conflict scope |
| [MEDIA-PIPELINE.md](docs/MEDIA-PIPELINE.md) | Chunked resumable upload FSM |
| [COMMUNITY.md](docs/COMMUNITY.md) | Intent, candidates, policy validation |
| [CROSS-PLATFORM.md](docs/CROSS-PLATFORM.md) | What must match on iOS/Android, and how |
| [PERFORMANCE.md](docs/PERFORMANCE.md) | How latency is measured, and the limits of it |
| [TESTING.md](docs/TESTING.md) | Unit, property, conformance, browser, benchmark |
| [TRADEOFFS.md](docs/TRADEOFFS.md) | Every decision with its cost stated |

## Getting started

```bash
pnpm install
pnpm run verify     # boundaries + typecheck + lint + tests
pnpm dev            # http://localhost:5173
pnpm e2e            # 42 browser tests, real Chromium
pnpm e2e:demo       # the 90-second demo, start to finish
pnpm bench          # deterministic latency scenarios
pnpm pages:build    # landing page + app → dist-pages/
pnpm pages:preview  # ...and serve it at the real Pages subpath
```

`pnpm bench` runs deterministic, seeded scenarios through the real input
pipeline and `pnpm bench --compare` fails the build on a regression beyond a
threshold — verified by injecting a 2ms stall into `apply()` and watching it
catch it in 7 of 9 scenarios. It needs a dev server running.

The harness immediately found something the previous three milestones had
missed: **the input task is dominated by caret restoration, not by `apply()` or
the DOM patch** — 97% of it for a large paste. Details and the corrected claim
in [PERFORMANCE.md](docs/PERFORMANCE.md).

## What this prototype optimizes for

Clear architectural boundaries, measurable performance, deterministic behavior,
failure resilience, debugging tools, and documented tradeoffs — not feature
count.

Two consequences worth stating up front:

- **It does not implement OT or a CRDT.** The sync layer is a versioned
  single-writer operation log with acknowledgement, replay, and idempotency.
  That is enough for offline editing and recovery; it is not enough for
  concurrent multi-writer merge, and the difference is stated rather than
  blurred. See [OFFLINE-SYNC.md](docs/OFFLINE-SYNC.md).
- **It builds a deliberately small custom editor** instead of using ProseMirror
  or Lexical, because a library would correctly hide the decisions this
  prototype exists to expose. The production recommendation is the opposite, and
  is written down in [TRADEOFFS.md](docs/TRADEOFFS.md) §1.
