# Contribution Core

An architecture prototype for a contribution composer — the journey from
*"I have something to share"* to *published*, including the parts that are not
an editor.

> **Milestone 6 of 13 complete; 7 (React subscriptions) next.** There is a working editor: type, format, split blocks,
> undo, redo. Underneath it are the pure TypeScript core (document model, nine
> operations with inverses, coalescing undo, serialization) and a DOM layer that
> patches only the blocks that changed. Covered by 261 unit and property tests,
> 15 cross-platform conformance fixtures, and 8 real-browser end-to-end tests.
>
> Latency is now measured, with both methods live and JSON export. First
> results in [PERFORMANCE.md](docs/PERFORMANCE.md): `apply()` and the DOM patch
> are at or near timer resolution even at 50K characters, and the original
> input→paint targets turned out to be a specification error — a 4ms P50 is not
> achievable on a 60Hz display by any editor, because waiting for the next
> vsync alone averages ~8ms. Targets revised accordingly.

## Can you use it?

For writing something and coming back to it — yes, as of Milestone 5. Verified
in a real browser:

| | |
| --- | --- |
| type, paste, format, split blocks, undo/redo | ✅ works |
| select-all → delete → keep typing | ✅ works |
| **survives a refresh** | ✅ **works** |
| offline edit → reconnect → replay | ✅ works (against a mock server in-page) |
| syncs to a real backend | ❌ no server exists; transport is mocked |
| attach media | ✅ works (chunked + resumable, against an in-page mock) |
| pick a community / see its rules | ✅ works (recommendations are a deterministic in-page mock) |
| publish | ❌ Milestone 13 |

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

Two further gaps worth knowing about, both real and both currently untested:
**IME composition** (anyone typing Chinese, Japanese, or Korean) and
**word-delete** (Ctrl+Backspace), which is handed back to the browser and so
falls outside the operation log.

```bash
pnpm install && pnpm dev     # http://localhost:5173 — type in the composer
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
apps/web                  React shell + metrics panel (HUD and Failure Lab: M8, M12)
packages/core             pure TS domain — zero dependencies, no DOM, no clock
packages/dom              input adapter + DOM renderer (owns the editable subtree)
packages/persistence      IndexedDB drafts + operation log
packages/sync             sync state machine, idempotent queue, mock transport
packages/media            resumable chunked upload state machine
packages/community        recommendation contract + policy fetching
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
```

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
