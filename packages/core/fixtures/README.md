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

## Planned coverage

| Path | Contract under test |
| --- | --- |
| `document/round-trip.json` | `deserialize(serialize(d)) ≡ d` |
| `operations/insert-text.json` | `InsertText` semantics, including mark inheritance |
| `operations/split-merge.json` | Block split/merge, id handling |
| `operations/marks-overlap.json` | Span normalization with overlapping marks |
| `operations/inverse.json` | The exact inverse each operation produces |
| `operations/unicode.json` | UTF-16 offsets across surrogate pairs and ZWJ sequences |
| `history/coalescing.json` | 300ms window and adjacency boundary cases |
| `policy/validation.json` | `(document, policy, context) → violations` |
| `intent/derivation.json` | `ContributionIntent` field-by-field |
| `sync/state-machine.json` | `(state, event) → state`, including illegal events |
| `media/upload-fsm.json` | `(state, event) → state` for the upload machine |

Populated from Milestone 2 onward, as each contract gains an implementation to
verify against.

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
