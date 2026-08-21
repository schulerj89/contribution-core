# Conformance Fixtures

These JSON files **are** the cross-platform contract. The prose in
`docs/CROSS-PLATFORM.md` explains them; these define them.

A Swift or Kotlin client implementing `ContributionCore` runs these same files
through a ~50-line test runner. When a platform drifts from the specification,
it shows up as a failing test naming the exact case — not as a bug report six
months later about a draft that opens differently on iOS.

## Format

Every fixture is `{ name, given, when, then }`:

```json
{
  "name": "insert-text-coalesces-within-window",
  "description": "Two adjacent inserts 100ms apart form one undo entry.",
  "given": { "document": { "…": "…" } },
  "when": { "operations": [ { "type": "InsertText", "…": "…" } ] },
  "then": {
    "document": { "…": "…" },
    "undoEntryCount": 1
  }
}
```

Fixtures are plain JSON with **no TypeScript in them**, deliberately. The moment
a fixture imports a TS helper it stops being runnable by other languages, and
the contract quietly becomes a Web-only contract.

## Current coverage

| Path | Contract under test |
| --- | --- |
| `document/round-trip.json` | Every block and mark type survives serialize → deserialize |
| `operations/insert-text-inherits-marks.json` | Boundary offsets resolve left, so typing continues a run |
| `operations/mark-inheritance-at-offset-zero.json` | Offset 0 necessarily resolves right — no preceding span |
| `operations/no-op-semantics.json` | Version advances, inverse is empty, no undo entry created |
| `history/delete-coalescing.json` | Backspace adjacency: each delete ends where the last began |
| `history/forward-delete-coalescing.json` | Forward-delete adjacency: repeats at a fixed offset |
| `history/coalesced-inverse-ordering.json` | Coalesced inverses replay newest-first |
| `sync/state-machine.json` | Every (state, event) pair, including illegal ones, plus retry ceilings |
| `history/coalescing-bounds.json` | The undo entry and stack ceilings |
| `operations/delete-mixed-marks-inverse.json` | Mixed-mark delete inverts to one InsertText per run |
| `operations/add-mark-partial-inverse.json` | Only the sub-ranges that changed are un-marked on undo |
| `operations/marks-overlap.json` | Canonical mark ordering (bold, italic, link) |
| `operations/split-merge-round-trip.json` | Split keeps block type; merge restores exactly |
| `operations/merge-different-types.json` | Cross-type merge inverts with SplitBlock + SetBlockType |
| `operations/utf16-offsets.json` | Offsets are UTF-16 code units; an emoji occupies two |
| `operations/invalid-offset-throws.json` | Out-of-range operations throw, never clamp |
| `history/coalescing-window.json` | 300ms window measured from the previous operation |
| `intent/derivation.json` | Topic-term ranking with an alphabetical tie-break; summary truncation; the FNV-1a content hash |
| `policy/validation.json` | Violations in a FIXED order — it decides what the user is told to fix first |
| `policy/title-missing-is-one-violation.json` | A blank required title is ONE violation, not one per title rule |
| `policy/poll-format.json` | A poll is the `poll` format, not an image; and it round-trips |

Plus, in `packages/media/fixtures/` with its own runner:

| Path | Contract under test |
| --- | --- |
| `upload-machine.json` | 30 transitions incl. illegal pairs; `cancel`/`fatal` precedence; `blocksPublish` for all nine states |

The upload machine lives outside `core` because `UploadEvent` carries a `File`,
which is a DOM type, and `core` has no DOM lib and no dependencies.

## Still to write

| Path | Lands with |
| --- | --- |
| `media/chunk-manifest.json` | Chunk planning and hashing, currently unit-tested only |

## Runner

`packages/core/src/conformance.test.ts` walks this directory and executes every
`.json` file. It is deliberately dumb — it reads JSON and calls the public API,
nothing else, because anything clever would be behavior a native client could
not reproduce.

Supported assertions: `then.document`, `then.inverse` (of the last operation),
`then.undoEntryCount`, `then.afterUndoAll`, `then.throws` (an `OperationError`
code), `then.syncTransitions`, `then.retryCeilings`, `then.historyBounds`,
`then.intent`, `then.violations`, and `then.isPublishable`. Every fixture additionally asserts that its resulting
document survives a serialization round trip.

Two guards keep the suite from passing vacuously:

- **Expectations must already be canonical.** The runner deserializes
  `then.document`, and deserialization normalizes — so without this check a
  fixture could state `[{"he"},{"llo"}]` where the answer is `[{"hello"}]`,
  pass in TypeScript, and fail a native runner comparing raw JSON.
- **Unknown `then` keys fail the run.** A fixture asserting something the runner
  does not implement would otherwise pass by doing nothing.

`platformOverrides` (below) is specified but **not implemented**; a fixture
carrying one currently fails rather than silently having no effect.

## Deliberate divergence

When a platform genuinely must differ, the fixture carries an explicit
`platformOverrides` key:

```json
"platformOverrides": {
  "ios": { "then": { "…": "…" }, "reason": "UITextInput reports … differently" }
}
```

This makes divergence a recorded decision with a stated reason, rather than
silent drift discovered later.
