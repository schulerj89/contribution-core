# Tradeoffs and Risks

Decisions worth arguing about, with the cost stated rather than implied. Format:
**decision → why → what it costs → when it should be revisited.**

---

## 1. Custom editor core instead of ProseMirror / Lexical / Slate

**Why.** The prototype's purpose is to expose latency and architecture
decisions. A mature library makes exactly those decisions for you and hides
them behind a good API. We would end up demonstrating that ProseMirror is well
engineered — which is true, and not the question.

**Cost.** Real and compounding. Production editors die on: IME composition,
Android soft keyboards (which lie about their input events), accessibility tree
semantics, paste sanitization from Word/Docs, RTL and bidi, browser selection
quirks, drag-and-drop, spellcheck integration, collaborative cursors. We handle
approximately none of these.

**Mitigation.** Scope is capped hard: paragraphs, headings, bold, italic, links,
media. No lists, tables, nesting, or collaborative cursors.

**Production recommendation, stated plainly.** For a real product at serious
scale, use ProseMirror or Lexical for the document model and rendering, and keep
the *surrounding* architecture from this prototype — the operation log, the
offline queue, the media FSM, the policy contracts, the measurement harness.
That is where the durable value is. The editor core is the demonstration, not
the recommendation.

**Revisit:** immediately, if this moved toward production.

---

## 2. `contenteditable` + `preventDefault` on every input

**Why.** Determinism. If the browser mutates the DOM, we have DOM we did not
model, cannot invert, and cannot replay. Owning the mutation is what makes the
operation log trustworthy.

**Cost.** IME, autocorrect, predictive text, and some Android keyboards need the
browser to own the DOM mid-word. We special-case composition
([HOT-PATH.md](./HOT-PATH.md)), during which we lose per-keystroke operation
granularity and our own latency measurement.

**Alternative rejected.** A fully synthetic surface (hidden input + custom caret
rendering) gives total control and destroys accessibility, native selection
gestures, and mobile text interaction. Worse tradeoff.

**The rule changed in Milestone 14: we no longer own plain text.**

Collapsed, in-block `insertText` and `deleteContent*` are now left to the
browser, and the model is reconciled from the DOM on `input`. Everything
structural — block splits and merges, marks, paste, undo — is still ours,
because a browser-authored split is DOM we cannot invert.

**Why.** Owning plain text means restoring the caret on every keystroke, and on
iOS Safari a `removeAllRanges()/addRange()` inside a prevented `beforeinput`
desyncs the browser's editing state: the NEXT keystroke produces no
`beforeinput` at all. Verified on a real iPhone, from an event log — one
Backspace worked, the second produced `keydown` and nothing else. The editor was
unusable on iOS and had been since it was written.

**What it costs.** The invariant in this section is now conditional. We no
longer author every mutation; for plain text we *derive* the operation by
diffing the DOM against the model. Determinism and replay survive — the diff is
narrowed to a prefix/suffix so marks outside the change are untouched, and the
resulting operation goes through `apply`, history, persistence and sync exactly
like any other. But the guarantee is weaker than "the DOM only ever changes
because we changed it", and that is a real reduction.

**What it bought, stated honestly.** Our own measured cost for typing fell to
essentially zero, because we stopped doing the work — not because anything got
faster. Method B, the browser-reported user-perceived latency, is **unchanged at
16ms P50 / 24ms max**. The work moved; it did not disappear. What actually
improved is correctness on a platform where the previous design did not function.

**What actually broke, on a real iPhone.** Not composition — iOS Safari sends
plain `insertText` with `isComposing=false` for ordinary typing. It was
**autocorrect**: Safari fires `insertReplacementText` with **null data**, which
carries no text we can model, so `intentFromInputEvent` correctly declines it and
lets the browser apply it. The contract for that path says "resync afterwards"
— and the resync was never implemented. The model kept the typo, and the next
keystroke patched the correction off the screen. Users saw text appear and then
vanish.

The lesson is narrower than "contenteditable is hard": **the declined-input path
is not an edge case.** On a phone it runs every time the keyboard fixes a word,
and a comment promising a resync is not a resync. It is now an `input` listener
that reconciles the model from the DOM, with the diff narrowed to the changed
range so marks outside it survive.

**Revisit:** if IME users are a meaningful segment — then a library (see 1).

---

## 3. Bypassing React for the editable surface

**Status after Milestone 7: the performance justification did not survive
measurement.** Recorded here rather than quietly dropped, because this document
promised to revisit it with data and the data went against the original claim.

**What was claimed.** That React reconciliation is the wrong tool for the
editable subtree — cost proportional to rendered blocks rather than edited ones
— and that this justified owning the DOM ourselves.

**What was measured.** React committing a one-character change to a whole
document, synchronously via `flushSync` so the number is React's work and not a
frame wait. Chromium, unthrottled, Vite dev build (unminified React
development build, so if anything pessimistic):

| Document | React commit p50 | p99 | Our DOM patch p99 |
| --- | --- | --- | --- |
| 3 blocks / 1.1K chars | 0.0 ms | 0.2 ms | 0.2–0.4 ms |
| 25 blocks / 9K | 0.1 ms | 0.6 ms | 0.5 ms |
| 125 blocks / 46K | 0.3 ms | 0.5 ms | 1.0 ms |
| 250 blocks / 92K | 0.6 ms | 1.0 ms | — |

React is the **same order of magnitude as our hand-written patcher**, and at
125 blocks it is faster in this comparison. Both are comfortably inside a frame.
The premise that reconciliation would be too slow is not supported.

**Caveats on that number, stated so it is not overread.** The React tree in the
experiment is flat `<p>{text}</p>` — no marks, so no nested `<strong>`/`<em>`/
`<a>`. A faithful React editor would do more work, but so does our patcher, and
it is our patcher's real number in the right-hand column. `flushSync` also
bypasses React's scheduler, which is the point of the next paragraph.

**What still justifies the exception, honestly:**

1. **Scheduling control, not speed.** React's concurrent scheduler may yield
   between a state update and the commit. That is correct for most UI and it is
   a *policy we do not control* on the one path where we need to. This argument
   survives; it was just never the argument the numbers were about.
2. **Selection ownership.** Caret restoration must happen in the same task as
   the mutation, and `Selection.setBaseAndExtent` is measurably the single
   largest cost of a keystroke (docs/HOT-PATH.md). Sequencing that against a
   React commit means reaching around React with layout effects and refs —
   paying its costs while bypassing its model.
3. **IME.** Composition needs the browser to own the DOM mid-word, and handing
   ownership back and forth is easier when we hold it to begin with. Untested,
   so this is reasoning rather than evidence.

**What this means in practice.** The exception is narrower than the docs
originally claimed and it should be described that way. It is not "React is too
slow for this"; it is "we want deterministic control of one 4ms task and of the
caret". If this moved toward production on top of ProseMirror or Lexical
(see §1), those libraries own the DOM for exactly reason 2, and the React
question would not arise separately.

**Cost, unchanged.** Two rendering systems in one application, and a boundary
where bugs live — three of them found by audit so far.

**Not revisiting again on performance grounds.** The measurement exists; the
answer is "React would have been fine". Any future removal is a simplification
decision, not a performance one.

---

## 4. Operation log instead of OT or CRDT

**Why.** Correct and testable for single-writer offline editing, which is the
actual requirement. OT and CRDT are weeks of work whose failure modes cannot be
honestly validated in a prototype.

**Cost.** No correct concurrent multi-writer merge. `baseVersion` conflicts
resolve as server-wins with a local backup and a visible conflict state.

**Why it is stated rather than glossed.** Claiming CRDT semantics over a
last-writer-wins log is a claim that survives a demo and fails in production,
which is the worst kind.

**Revisit:** if multi-device concurrent editing becomes a requirement. The seam
is deliberately in the right place — `sync` depends only on `core`'s operation
types — so Yjs/Automerge could slot in with the operation log kept beneath it as
the persistence layer.

---

## 5. Flat block list instead of a nested tree

**Why.** Cheap block lookup, trivial keyed DOM diff, simpler operations.
Contributions are a sequence of blocks.

**Cost.** No nested structures (list inside quote inside list).

**Migration path.** Additive: a `parentId` field on `Block`. Left open on
purpose.

---

## 6. `O(blocks)` reference copy per keystroke

**Why.** Structural sharing gives cheap identity diffs and free undo snapshots.
The block array clone is references only.

**Cost.** Grows linearly with block count. Negligible at ~1K blocks; not free at
50K.

**Mitigation.** Milestone 9 measures it. If it appears in the P99, the fix is a
chunked or persistent list structure.

**Deliberately deferred:** we are not paying that complexity before the
benchmark asks for it. Recording the ceiling now is the point — it should be a
known limit, not a discovery.

---

## 7. UTF-16 code-unit offsets

**Why.** Matches JS strings and DOM selection exactly, so the hot path needs
zero conversion.

**Cost.** Not grapheme clusters. Emoji with modifiers, flags, and ZWJ sequences
span multiple units. Naive cursor movement splits them.

**Mitigation.** Grapheme awareness lives in the **input adapter** (using
`Intl.Segmenter`), never in the model. Swift must convert from `String.Index`
at its boundary. Covered by conformance fixtures because this is a classic
cross-platform divergence.

---

## 8. Upload state kept out of the document

**Why.** Progress ticks are not part of the contribution. Putting them in the
document would make every tick an undo entry, an oplog append, and a sync
payload — and would make undo step backwards through upload progress.

**Cost.** Two stores to keep consistent, and orphan handling (media block
deleted mid-upload must cancel the upload; upload completing after its block was
removed must be garbage-collected).

**Mitigation.** Explicit reconciliation on document change, tested.

---

## 9. Mocked services (recommendations, upload backend, sync server)

**Why.** Deterministic, seeded mocks make failure scenarios repeatable and tests
assertable. A demo depending on a live service is a demo that fails on stage.

**Cost.** Nothing is validated against real network conditions, real latency
distributions, or real ranking behavior. Real backends surface problems mocks
cannot.

**Explicitly not claimed:** that this validates production behavior. It
validates *client* behavior under specified conditions.

---

## 10. Measurement fidelity

**Why.** True photon latency is not observable from JavaScript. We use two
imperfect methods that fail differently ([PERFORMANCE.md](./PERFORMANCE.md)).

**Cost.** No single authoritative number. Method A is precise about a slightly
wrong quantity; Method B is coarse about the right one.

**Risk.** A reader treats the estimate as ground truth.

**Mitigation.** Every reported number ships with its method, scenario, and
environment. The repo never reports a number it did not measure.

---

## 11. pnpm workspace with seven packages

**Why.** Package boundaries are enforceable (`hoist=false` plus
`scripts/check-boundaries.mjs`); folder boundaries are not. The layering is the
architecture, so it should fail the build when violated.

**Cost.** More ceremony than a single package: seven `package.json` files,
project references, a slower cold install.

**Judgment.** Worth it here specifically because the dependency direction *is*
the thesis. In a product repo of this size it would likely be over-engineering,
and that is worth saying out loud.

---

## 12. Revising the operation set during Milestone 2

**What changed.** `InsertMedia` became `InsertBlock { block, atIndex }`,
`ApplyResult.inverse` became a list, and `SetBlockType` became a discriminated
union carrying `level` for headings.

**Why.** Each was found by writing `apply()` and its invertibility property
test, not by reasoning about the design:

- `RemoveBlock` had no valid inverse. Restoring a deleted paragraph requires an
  operation carrying its content, and the original nine had none. The gap was
  invisible on paper because "InsertMedia inverts to RemoveBlock" reads fine in
  one direction.
- A single-operation inverse loses information in three cases (see
  DOCUMENT-MODEL.md). The property test `apply(inverse(op)) ≡ identity` failed
  immediately on mixed-mark deletes.
- An optional `level` on `SetBlockType` pushes a "which level did they mean?"
  decision into every platform's `apply()` — a guaranteed source of drift.

**Cost.** The Milestone 1 documents were wrong, and anyone who read them has a
stale mental model. Wire-format changes are expensive once clients exist; this
one was free only because no client exists yet.

**The general lesson, worth stating.** The operation set is the part of this
system most expensive to change later and the part hardest to validate by
inspection. Writing the invertibility property test *before* the docs would have
caught all three. For the remaining milestones the order is: property test
first, then implementation, then documentation.

**Residual risk.** `InsertBlock` carries a whole block, so it is the one
operation whose payload grows with content. A paste of a large block produces a
large log entry. Acceptable — it is bounded by the block, and the alternative
(a content-free insert plus a stream of InsertText ops) is worse for both replay
cost and readability.

---

## 13. Validating link schemes in core

**Decision.** `deserialize` rejects link hrefs whose scheme is not `http:`,
`https:`, or `mailto:`. Relative hrefs are allowed.

**Why in core rather than the renderer.** A `javascript:` href is an XSS vector,
and "which links are valid" is document semantics, not presentation. Left to
each renderer it would have to be reimplemented — correctly — three times, and
the first platform to forget carries the vulnerability alone.

**Cost.** Core now encodes a security policy, which is a slight widening of its
remit. An allowlist also rejects schemes a future product might want
(`tel:`, deep links); adding one is a wire-format change requiring all clients
to agree, which is arguably the correct level of friction.

**Not sufficient on its own.** The renderer must still escape, and this does not
address open-redirect or phishing concerns. It closes one specific hole at the
layer where all three platforms share an answer.

---

## 14. Duplicate marks are rejected, not resolved

**Decision.** A span carrying two marks of the same type fails deserialization.

**Why.** `normalizeMarks` internally keeps the last of each type. Exposing that
as a wire-format rule would make correctness depend on an arbitrary tie-break
that a Swift or Kotlin implementer, writing "at most one mark per type," is
equally likely to resolve as first-wins — producing two clients that render
different links for identical bytes. Rejecting removes the ambiguity instead of
documenting it.

**Cost.** A lenient client that emits duplicates gets an error rather than a
best-effort read. Correct for a prototype defining a contract; a mature system
might prefer to accept and repair at a version boundary.

---

## 15. `InputIntent` as the input contract

**Decision.** The Milestone 1 sketch had
`InputAdapter.toOperation(event: InputEvent, …): Operation | null`. Milestone 3
split it into a thin DOM shim (`intentFromInputEvent`) plus a pure function
(`toOperations(doc, selection, intent, ids): Operation[] | null`).

**Why.** Both halves of the original were wrong, and both for the same reason as
the earlier op-set correction — assuming a 1:1 mapping:

- Taking an `InputEvent` welded the decision logic to the browser, so it could
  not be tested without a DOM and could not be a cross-platform contract. As a
  pure function it is testable with no browser at all, and `InputIntent` becomes
  the thing a Swift `UITextInput` adapter and an Android `InputConnection`
  adapter both produce.
- One intent routinely produces several operations. Typing a character over a
  selection spanning three blocks is: delete, delete, two block removals, a
  merge, and an insert.

**Cost.** An extra indirection for what looks like a simple mapping, and one
more type in the cross-platform contract to keep aligned.

**Residual risk.** `deleteWordBackward` and friends report only a direction; the
actual range is in `getTargetRanges()`. We decline them and let the browser
handle it rather than guessing at a grapheme, which means word-delete currently
falls outside our operation log. That is a real gap, not a resolved one.

---

## 16. Rebuilding block children instead of a fine-grained inner diff

**Decision.** The patcher works at block granularity. A changed block either
takes an in-place text update (when its span structure is unchanged) or has its
children rebuilt wholesale. There is no diffing *within* a block.

**Why.** The optimization that matters is skipping untouched blocks, which
structural sharing makes a single `===` check. Within a block, `O(spans)` is
what the cost model already budgets, and a fine-grained inner diff is a large
amount of subtle code for a case that is a handful of elements wide.

**Cost.** Applying a mark to a paragraph rebuilds that paragraph's DOM. For a
very large single block, this is more work than necessary.

**What makes it safe.** The in-place text path is an optimization that could
silently diverge from the full renderer, so the property test (`P1`) checks
every patch against a full render as an oracle. Verified it bites: loosening the
`sameShape` guard turns P1 red immediately.

---

## 17. Adding a format costs five files, not two

Milestone 1 claimed a renderer registry would make *"adding a `poll` format
touches two files"* true. Milestone 10 added `poll` for real. **The claim was
wrong, and the registry would not have saved it.**

**Measured cost.** Adding `poll` touched five source files:

| File | Change |
|---|---|
| `core/src/document.ts` | `PollBlock`, plus `BlockType` and the `Block` union |
| `core/src/serialize.ts` | a `parseBlock` case |
| `core/src/intent-derive.ts` | `detectFormats` |
| `core/src/policy-validate.ts` | `checkFormats` |
| `dom/src/render.ts` | `blockTagName` and `renderPoll` |

`formats.ts` was untouched only because `'poll'` already existed in
`FormatType`. A format that is genuinely new — `embed`, say — makes it six.

**Why a registry would not have helped.** `Block` is a closed discriminated
union, and that is the point of it. The compiler's exhaustiveness checking is
what makes every one of those sites *impossible to forget*. A renderer registry
would have removed exactly one of the five entries above (`render.ts`) and
replaced compile-time exhaustiveness with a runtime lookup that fails silently
on an unregistered type. The original claim mistook "fewer files" for "better",
and the two files it imagined were the two that matter least.

**What it caught.** Adding a second non-text block type exposed three latent
bugs, all the same mistake: treating `!isTextBlock(block)` as a synonym for
"image". A poll was reported as a disallowed *image* by `checkFormats`, counted
as an *image* in `detectFormats`, and swept into the attachment-count and
alt-text checks in `checkMedia`. Nothing was wrong while `media` was the only
non-text block; all three became wrong the moment it wasn't. `poll-format.json`
pins each one, and reverting either dispatch fails it.

**Honest status:** the format-extension story is now a demonstrated property
with a real number attached. The number is five, not two, and the extensibility
that matters turned out to be the compiler refusing to let a case be skipped —
not the file count.

---

## 18. Post-paint tasks report and continue, rather than failing fast

**Decision.** Each task in the post-paint queue runs in its own `try`/`catch`;
a failure goes to `reportError` and the batch continues.

**Why.** The queue carries persistence, sync, the React notification, and
metrics — independent concerns that happen to share a drain. Before this, one
throwing task dropped everything queued behind it, so a storage-quota error
would present as the UI silently ceasing to update, intermittently, with only a
window `error` event to explain it.

**Cost.** Errors are no longer loud by default. A task that fails every frame
will spam `reportError` rather than halting anything, which is harder to notice
in development than a thrown exception.

**Why still correct.** These tasks are *deferred and independent by design*. If
one of them needs to halt the others, that coupling should be explicit rather
than an accident of iteration order.

**Revisit:** if a task ever genuinely depends on an earlier one succeeding —
which would mean it does not belong in this queue.

---

## Open questions

- ~~Does bypassing React for the editable surface actually show up in the P99?~~
  **Answered.** Milestone 7 measured the counterfactual directly (§3) and
  Milestone 8's harness confirms the shape: the synchronous input task is
  0.2–0.5ms P50 for typing, and a React commit per keystroke would land on top
  of that. The harness also found that the task is dominated by *selection
  restore*, not by `apply` or the DOM patch — so the React bypass is buying
  less than the original framing implied, and the next optimisation worth
  making is in caret restoration rather than anywhere React touches.
- Is the 500ms / 64-op persistence flush ceiling the right bound for worst-case
  data loss?
- Should `ContributionIntent` be computed in a Worker at 100K chars, or is idle
  scheduling sufficient?
- Where exactly does the `O(blocks)` copy stop being free? Milestone 9 answers.
  The harness now makes it a one-command question: `pnpm bench --full` runs the
  100K-char scenarios.
- Why is caret restoration 3.2ms for a 2000-character paste when the DOM patch
  is 0.00ms? Newly visible in Milestone 8, not yet investigated.
