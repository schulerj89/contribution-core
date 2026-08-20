# Contribution Core

An architecture prototype for a contribution composer — the journey from
*"I have something to share"* to *published*, including the parts that are not
an editor.

> **Milestone 2 of 13.** The architecture plan, the workspace structure, and the
> pure TypeScript core are in place: the document model, the nine operations
> with their inverses, undo/redo with coalescing, and serialization — covered by
> 129 tests including property-based invariants and 15 cross-platform
> conformance fixtures. The editor, persistence, sync, media, and measurement
> layers land in
> the milestones that follow. **No performance numbers have been measured yet** —
> every figure in the docs is a target, and targets are labelled as such.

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
apps/web                  React shell, HUD, Failure Lab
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
