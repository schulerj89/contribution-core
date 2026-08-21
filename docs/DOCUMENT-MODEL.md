# Document and Operation Model

The part of the system with a specification. Every rule here must hold
identically on Web, iOS, and Android — see [CROSS-PLATFORM.md](./CROSS-PLATFORM.md).

## Schema

```ts
Document = {
  id: DocumentId
  schemaVersion: number  // required; deserialize refuses anything else
  blocks: Block[]        // flat, ordered
  version: number        // non-negative integer; +1 per applied operation
}

Block =
  | { id, type: 'paragraph', spans: Span[] }
  | { id, type: 'heading', level: 1|2|3, spans: Span[] }
  | { id, type: 'media', mediaId, alt?, caption? }

Span = { text: string, marks: Mark[] }
Mark = { type: 'bold' } | { type: 'italic' } | { type: 'link', href: string }

Position  = { blockId: BlockId, offset: number }   // offset counts UTF-16 units
Selection = { anchor: Position, focus: Position }
```

### Why flat blocks

A contribution is a sequence of blocks. Nesting (lists in quotes in lists) buys
expressiveness the product does not need and costs a tree walk on every position
resolution and every render diff. A flat list makes block lookup a single linear
scan and makes the DOM patch a keyed list diff — the simplest correct thing.
(Lookup is `O(blocks)`, not `O(1)`; see [HOT-PATH.md](./HOT-PATH.md) for the
measured cost and the deferred index-map option.)

If nesting is needed later, the migration is a `parentId` on `Block`, which is
additive to the wire format. That path is left open deliberately.

### Why block-local offsets

The alternative — a document-global character offset — means every keystroke in
a 100K-char document must scan blocks to find which one contains the offset.
`O(n)` per keystroke, in the hot path, growing with document size. That is
exactly the failure mode the prototype exists to avoid.

Block-local offsets make edit cost proportional to the edited block. This is the
single most consequential modeling decision here; everything in
[HOT-PATH.md](./HOT-PATH.md) depends on it.

Cost of the choice: operations that span blocks (a multi-block delete) need to
resolve a *range* across blocks, which is `O(blocks in range)` — correct, since
that is genuinely how much work the edit is.

### Offsets are UTF-16 code units

Chosen because it matches JS strings and DOM selection natively, so the hot path
needs zero conversion. The cost is that offsets are **not** grapheme clusters:
an emoji with a skin-tone modifier is several units. The rule for cross-platform
parity is therefore explicit — Swift must convert from `String.Index` to UTF-16
offsets at the boundary, Kotlin's `String` is already UTF-16 — and cursor
movement must be grapheme-aware in the *input adapter*, never in the model.
Getting this wrong is how you ship an editor that splits emoji in half, so it is
called out in the conformance fixtures.

## Operations

Operations are **data**: serializable structs, no closures, no functions.

```ts
InsertText   { blockId, offset, text, marks? }
DeleteText   { blockId, offset, length }
SplitBlock   { blockId, offset, newBlockId }
MergeBlock   { blockId, intoBlockId }
SetBlockType { blockId, blockType: 'paragraph' }
           | { blockId, blockType: 'heading', level }
AddMark      { range, mark }
RemoveMark   { range, markType }
InsertBlock  { block, atIndex }
RemoveBlock  { blockId }
```

> **Changed during Milestone 2.** The Milestone 1 sketch had `InsertMedia`
> instead of `InsertBlock`. Writing `apply()` showed that `RemoveBlock` was not
> invertible — restoring a deleted paragraph needs an operation that carries its
> content, and nothing in the set could. `InsertBlock` is the general form:
> attaching media is `InsertBlock` with a `MediaBlock`, and it is the natural
> partner to `ContributionFormat.createBlock()`, so a new format needs no
> bespoke insert operation. `SetBlockType` also became a discriminated union, so
> a heading can never exist without a level. See TRADEOFFS.md §12.

Every operation carries its own new ids (`newBlockId`, `blockId`) rather than
generating them inside `apply`. **`apply` must be deterministic and pure** — if
it minted ids internally, replaying the same log twice would produce different
documents, and offline replay would be unverifiable. Id generation happens in
the adapter, before the operation exists.

### The core function

```ts
apply(doc: Document, op: Operation): ApplyResult
// ApplyResult = { doc: Document, inverse: Operation[] }
```

**`inverse` is a list, not a single operation.** This is the other Milestone 1
correction, and it is not a detail — a single-operation inverse is simply wrong
for three real cases:

| Case | Why one operation cannot do it |
| --- | --- |
| Deleting `he` + **`llo`** | `InsertText` carries one mark set; restoring mixed content takes one insert per mark run |
| Bolding a partly-bold selection | Only the sub-ranges that actually changed may be un-bolded, so the inverse is one `RemoveMark` per changed run |
| Merging a heading into a paragraph | Needs `SplitBlock` **and** `SetBlockType` — split alone brings the heading back as a paragraph |

Each of these has a conformance fixture, because each is a place a native
client would plausibly implement it wrong and not notice until a user lost
formatting on undo.

Properties that must hold, enforced by property-based tests:

1. **Purity** — `doc` is never mutated. `apply` called twice with the same
   inputs yields deep-equal outputs.
2. **Invertibility** — `apply(apply(d, op).doc, inverse).doc` deep-equals `d`,
   including `version`-independent structure.
3. **Determinism of replay** — folding an op log over the empty document yields
   the same document on every run and every platform.
4. **Serialization identity** — `deserialize(serialize(d))` deep-equals `d`.
5. **Version monotonicity** — `apply` increments `version` by exactly 1.

Invalid operations (offset past end, unknown block id) **throw a typed
`OperationError`** rather than silently clamping. Silent clamping would let a
corrupt op log produce a plausible-but-wrong document, which is the worst
possible outcome for an offline system — you want the conflict surfaced.

### Structural sharing

`apply` clones the edited block and the `blocks` array; untouched blocks are
shared by reference. This makes the DOM patch a cheap identity diff
(`prev.blocks[i] === next.blocks[i]` → skip) and gives undo snapshots for free
without deep copies.

## Undo/redo

Inversion-based, not snapshot-based. The history stack holds `Operation[]`
entries and their inverses.

**Coalescing.** Consecutive operations merge into one undo entry when all hold:

- same `blockId`
- both are `InsertText` (or both `DeleteText`) — never mixed
- within a **300 ms** window **of the previous operation**, not of the entry's
  start, so continuous typing stays one entry indefinitely
- adjacent, where adjacency differs by operation kind:

  | Kind | Rule | Why |
  | --- | --- | --- |
  | `InsertText` | `next.offset === prev.offset + prev.text.length` | typing moves forward |
  | `DeleteText` (backspace) | `next.offset + next.length === prev.offset` | backspace walks backwards |
  | `DeleteText` (forward-delete) | `next.offset === prev.offset` | text is pulled leftwards into a fixed caret |

Any other operation, a selection change to a different block, or a blur closes
the current entry. The result is that undo removes a word, not a letter, which
is what users expect.

**Two bounds, both contract values.** The window slides — it is measured from
the previous operation, not the entry start — so continuous typing never closes
an entry on its own:

| Bound | Value | Why |
| --- | --- | --- |
| `MAX_COALESCED_OPS` | 200 | Merging rebuilds the entry's arrays, so an uncapped entry is `O(n)` per keystroke and `O(n²)` over a burst, **inside the input task**. Measured: 0.0075 ms/keystroke at the start of a paragraph, 0.0278 ms by keystroke 8000, with a single entry holding 16,000 operations |
| `MAX_UNDO_ENTRIES` | 200 | The stack otherwise grows for the life of the draft |

Reaching the first means undo removes a large chunk at once — the accepted cost
of bounding both the copy and the memory. At ~8 characters/second, 200 is ~25
seconds of typing with no pause over 300 ms and no caret movement.

**Operations that change nothing are not recorded.** An empty `InsertText`, a
zero-length `DeleteText`, or an `AddMark` over an already-marked range returns
an empty inverse. Such an operation still advances `version` — version counts
operations, and the sync layer's conflict arithmetic depends on that — but it
must **not** create an undo entry. Recording one would clear the redo stack
after an action the user cannot see, and add an undo step that visibly does
nothing. Clicking **Bold** with a collapsed caret is an ordinary way to reach
this.

These exact rules are part of the cross-platform contract — a Swift client that
coalesces on a 500ms window produces a visibly different product — so they are
encoded in conformance fixtures rather than left to each platform's judgment.

**Invariants under test:** undo to depth N then redo to depth N returns to the
identical document; undo past the beginning is a no-op; a new edit after undo
truncates the redo stack.

## Serialization

The wire format is the schema above, as JSON, versioned with a `schemaVersion`.
Because operations are data, the log serializes with the same machinery. One
representation serves four purposes: undo stack, persistence log, sync payload,
and test fixture — which is what keeps replay, recovery, and cross-platform
conformance from each needing their own encoding.

## Conformance fixtures

`packages/core/fixtures/**/*.json`:

```json
{
  "name": "coalescing-window",
  "description": "why this case exists",
  "given": { "document": { "...Document..." } },
  "when":  { "operations": [ { "at": 0, "op": { "...Operation..." } } ] },
  "then":  {
    "document": { "...Document..." },
    "inverse": [ { "...Operation..." } ],
    "undoEntryCount": 2,
    "afterUndoAll": { "...Document..." },
    "throws": "OFFSET_OUT_OF_RANGE"
  }
}
```

Every `then` key is optional; `throws` is mutually exclusive with the rest.
`at` is a timestamp in milliseconds, which is what makes coalescing boundaries
testable without a clock.

Two rules that keep the suite honest, both enforced by the runner:

- **Expectations must already be canonical.** The runner deserializes
  `then.document`, which normalizes it — so without a check, a fixture could
  state `[{"he"},{"llo"}]` where the answer is `[{"hello"}]`, pass here, and
  fail a native runner that compares raw JSON.
- **Unknown `then` keys fail.** A fixture asserting something the runner does
  not implement would otherwise pass by doing nothing, which is the worst
  outcome available for a contract suite.

The TS suite runs these. A Swift or Kotlin implementation runs the same files.
Divergence shows up as a failing test in the client that drifted — not as a
support ticket. Current coverage is listed in
`packages/core/fixtures/README.md`.
