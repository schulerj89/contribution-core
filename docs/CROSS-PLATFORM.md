# Cross-Platform Semantic Contracts

We implement **Web only**. This document is the deliverable that would let a
Swift and a Kotlin client behave identically without sharing a line of code.

## The claim, bounded

We are **not** claiming the TypeScript should be shipped to native clients
(via JS bridges, WASM, or KMP). Those are real options with real costs — bridge
latency on exactly the path we are protecting, binary size, debuggability — and
this prototype does not need to take that bet.

The claim is narrower and more durable:

> **Shared behavioral contracts. Platform-native implementations. Shared test
> vectors.**

The artifact that makes it real is not an interface — it is the **conformance
fixture suite**, a set of JSON files any language can execute.

## What must be identical

| Concept | Contract | Why divergence hurts |
| --- | --- | --- |
| **Document schema** | Field names, types, `schemaVersion`, JSON wire format | A draft started on iOS must open on Web |
| **Offset semantics** | UTF-16 code units, block-local | Off-by-one caret bugs; split emoji |
| **Operation set** | Exactly the 9 ops in DOCUMENT-MODEL.md | An op one client cannot apply breaks replay |
| **Operation semantics** | `apply` result for a given (doc, op) | Replay divergence = silent corruption |
| **Inverse** | The exact inverse *list* each op produces | Undo differs across devices; a single-op inverse loses marks |
| **Undo coalescing** | 300ms window, same block, adjacent, same kind | Undo removes a word on Web, a letter on iOS |
| **Undo bounds** | 200 ops per entry, 200 entries retained | A different ceiling removes a different amount of text, and an uncapped one grows the input task |
| **Validation errors** | Same violations for same (doc, policy) | Passes on Web, blocked on Android |
| **Draft lifecycle** | `draft → dirty → saving → saved → publishing → published` | Recovery logic diverges |
| **Sync state machine** | 6 states + transitions in OFFLINE-SYNC.md | Inconsistent status UI, wrong retry behavior |
| **Idempotency** | Client `opId` UUID, server dedupes | Lost-ack duplicates text on one platform only |
| **Retry policy** | Exponential backoff + full jitter, 30s cap | One platform stampedes the backend |
| **Media FSM** | 9 states in MEDIA-PIPELINE.md | "Resume" means different things |
| **Chunk protocol** | 256KB chunks, index+hash manifest, manifest query | An upload started on iOS cannot resume on Web |
| **Intent derivation** | Fields, truncation length, term extraction | Different recommendations for the same draft |
| **`InputIntent` → operations** | The operation list each intent produces for a given (doc, selection) | Enter splits differently, backspace merges differently |
| **Grapheme boundaries** | Backspace/delete move by grapheme, not code unit | One platform splits emoji in half |

## What is deliberately platform-native

| Concern | Web | iOS | Android |
| --- | --- | --- | --- |
| Editable surface | `contenteditable` + DOM patch | `UITextView` / custom `CALayer` | `EditText` / Compose |
| Input → operation | `beforeinput` adapter | `UIKeyInput` / `UITextInput` | `InputConnection` |
| IME/composition | `compositionstart/end` | marked text | composing spans |
| Storage | IndexedDB | Core Data / SQLite | Room / SQLite |
| Background upload | fetch + worker | `URLSession` background | `WorkManager` |
| Concurrency | event loop + workers | GCD / structured concurrency | coroutines |
| Rendering of formats | DOM renderer registry | SwiftUI view registry | Composable registry |
| Reachability | `navigator.onLine` + probes | `NWPathMonitor` | `ConnectivityManager` |

The line between the tables: **the first is a specification, the second is an
implementation detail.** If a concern's divergence would produce a different
*document* or a different *user-visible outcome*, it belongs in table one.

## Mechanism: conformance fixtures

`packages/core/fixtures/` — plain JSON, no TS:

Each is `{ name, description, given, when, then }`. The TS suite has a generic
runner. A Swift client writes a ~50-line `XCTest` runner over the same files;
Kotlin the same. **The fixtures are the contract**; prose in this file is the
explanation.

The authoritative list of what exists — and what is still to write — lives in
[`packages/core/fixtures/README.md`](../packages/core/fixtures/README.md), so
there is one place to keep current rather than two. The runner refuses any
fixture using an assertion it does not implement, so a fixture cannot pass by
silently doing nothing. The format is specified in
[DOCUMENT-MODEL.md](./DOCUMENT-MODEL.md).

**22 fixtures across two packages** as of Milestone 13. `policy/` and `intent/`
landed with Milestone 10; the upload machine landed with Milestone 11 and lives
in `packages/media/fixtures/` rather than `core`, because `UploadEvent` carries
a `File` and `core` has no DOM lib. It has its own ~70-line runner, which is
the same shape a Swift or Kotlin client would write.

Two fixtures are worth reading as examples of what a fixture is FOR, since both
pin behaviour a reimplementation would plausibly get wrong:

- `policy/title-missing-is-one-violation.json` — a blank required title yields
  ONE violation, not one per title rule. It uses a *whitespace-only* title,
  because an empty string is usually special-cased anyway while `"   "` has
  non-zero length and trips a naive length check.
- `policy/poll-format.json` — a poll counts as the `poll` format and NOT as an
  image. Three separate places in this codebase treated "not a text block" as a
  synonym for "image", and all three were wrong the moment a second non-text
  block type existed.

When a platform must diverge, the fixture would carry an explicit
`platformOverrides` key so divergence becomes a recorded decision rather than
silent drift. **Not implemented yet** — the runner currently fails any fixture
carrying one, rather than ignoring it and appearing to pass.

## Suggested native shape

The layering in ARCHITECTURE §1 is language-agnostic on purpose:

```
Swift:   ContributionCore.framework   (pure Swift, no UIKit)  ← mirrors packages/core
         + adapters for UITextInput, Core Data, URLSession
Kotlin:  contribution-core module     (pure Kotlin, no Android deps) ← mirrors packages/core
         + adapters for InputConnection, Room, WorkManager
```

The rule that makes it work is the same one enforced by
`scripts/check-boundaries.mjs` here: **the core module imports nothing from its
platform.** A `ContributionCore.framework` that imports UIKit cannot be tested
on the same fixtures, and will drift.

## Honest gaps

- Fixtures cover *semantics*, not *performance*. Each platform needs its own
  latency budget and its own harness; a shared 4ms P50 target across a desktop
  browser and a mid-tier Android device would be a meaningless number.
- IME and text-input behavior genuinely differ. Conformance stops at the
  operation boundary: given the same operation, produce the same document. How
  each platform's input produces that operation is native, and is where real
  divergence risk lives.
- Accessibility semantics are not specified here and would need their own
  contract before this went to production.
