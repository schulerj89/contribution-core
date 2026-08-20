# Document and Operation Model

The part of the system with a specification. Every rule here must hold
identically on Web, iOS, and Android — see [CROSS-PLATFORM.md](./CROSS-PLATFORM.md).

## Schema

```ts
Document = {
  id: DocumentId
  blocks: Block[]        // flat, ordered
  version: number        // increments once per applied operation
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
resolution and every render diff. A flat list makes block lookup an `O(1)` map
hit and makes the DOM patch a keyed list diff — the simplest correct thing.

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
SetBlockType { blockId, blockType }
AddMark      { range, mark }
RemoveMark   { range, markType }
InsertMedia  { afterBlockId | atIndex, blockId, mediaId }
RemoveBlock  { blockId }
```

Every operation carries its own new ids (`newBlockId`, `blockId`) rather than
generating them inside `apply`. **`apply` must be deterministic and pure** — if
it minted ids internally, replaying the same log twice would produce different
documents, and offline replay would be unverifiable. Id generation happens in
the adapter, before the operation exists.

### The core function

```ts
apply(doc: Document, op: Operation): ApplyResult
// ApplyResult = { doc: Document, inverse: Operation }
```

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
- adjacent: next offset equals previous `offset + text.length`
- within a **300 ms** window of the previous edit

Any other operation, a selection change to a different block, or a blur closes
the current entry. The result is that undo removes a word, not a letter, which
is what users expect.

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

`packages/core/fixtures/*.json`:

```json
{
  "name": "insert-text-coalesces-within-window",
  "initial": { "...Document..." },
  "operations": [ { "...Operation..." } ],
  "expected": { "...Document..." },
  "expectedUndoEntries": 1
}
```

The TS suite runs these. A Swift or Kotlin implementation runs the same files.
Divergence shows up as a failing test in the client that drifted — not as a
support ticket.
