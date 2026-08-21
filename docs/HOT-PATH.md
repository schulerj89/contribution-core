# The Hot Path

The single latency-sensitive loop in the product. Everything here exists to keep
this loop small, synchronous, and provably free of unrelated work.

## Definition

**Hot path** = the synchronous task that begins when the browser delivers an
input event and ends when the browser paints the resulting glyph. Work in this
task delays the character. Work outside it does not.

The design does not try to make the hot path *fast in general*. It tries to make
it **small and bounded**, so its cost is a function of the edited block rather
than the document.

## The loop

```
┌─ beforeinput ─────────────────────────────── native listener, capture, {passive:false}
│  t0 = performance.now()
│
│  1. preventDefault()  — STRUCTURAL INPUT ONLY (Milestone 14)
│       We own block splits, merges, marks and paste: the browser's default
│       behaviour there produces DOM we did not model and cannot invert.
│       Plain text and in-block deletion are NOT prevented — the browser
│       performs them and we reconcile from the DOM on `input`, because
│       restoring the caret inside a prevented beforeinput desyncs iOS
│       Safari and made the editor unusable there. See TRADEOFFS §2.
│
│  2. InputAdapter.toOperation(event, selection) -> Operation | null
│       Pure. Maps inputType ('insertText', 'deleteContentBackward',
│       'insertParagraph', 'formatBold', …) to a core Operation.
│       Returns null for anything unhandled -> we let the browser have it
│       and resync, rather than silently dropping user input.
│
│  3. core.apply(doc, op) -> { doc, inverse }
│       Structural sharing. Clones the edited block and the block array.
│       No traversal of untouched blocks. No serialization.
│
│  4. DomRenderer.patch(prev, next)
│       Diffs by block identity. For a text insert in one paragraph, this
│       is one text-node write. Untouched blocks are not visited.
│
│  5. Selection.restore(next.selection)
│       Must happen in this same task. A caret that lands one frame late
│       reads as lag even when the glyph did not.
│
│  6. metrics.mark(t0)
│       Fixed-size ring buffer, preallocated, no object allocation.
│
└─ return
   ▼
 PAINT
```

Steps 1–6 are one task. There is no `await` in it, no promise, no
`queueMicrotask` that does real work.

## After paint

A single scheduler drains deferred work. It fires on `requestAnimationFrame`
followed by a `MessageChannel` post, which lands *after* the frame is composited
rather than before it — `rAF` alone would put this work back inside the frame we
are trying to protect.

```
scheduler.flush()
  ├─ notifySubscribers()      coalesced: N edits in one frame -> 1 notification
  ├─ persistence.enqueue()    batched, flushed on idle or every ~500ms
  ├─ sync.enqueue()           batched
  ├─ community.schedule()     debounced ~400ms, abortable
  └─ metrics.flush()          idle
```

Under sustained fast typing the scheduler intentionally *starves*: if frames are
back to back, low-priority work waits. Persistence has a hard ceiling
(`flush at least every 500ms or 64 ops`) so starvation cannot become data loss.
That ceiling is the tradeoff — a bounded amount of unsaved work in exchange for
uninterrupted typing — and it is a deliberate choice, not an oversight.

Three properties of the drain that are not obvious:

- **The queue is swapped before it runs.** A task that schedules more work lands
  in the *next* frame. Otherwise a self-rescheduling task extends the current
  batch indefinitely — into the frame budget it exists to stay out of.
- **A failing task does not take the batch with it.** Each runs in its own
  `try`/`catch` and errors go to `reportError`. These tasks are persistence,
  sync, and the React notification; letting one storage-quota error drop the
  notification queued behind it would present as the UI silently ceasing to
  update, intermittently.
- **Disposal stops the batch mid-flight.** A post-paint task may tear the editor
  down; the work behind it must not run against a detached host.

Each of these is a bug that existed before it was a rule.

## Banned from the hot path

| Banned | Where it goes instead |
| --- | --- |
| `fetch` / XHR / WebSocket send | sync queue, post-paint |
| IndexedDB read/write | persistence batch, post-paint |
| `JSON.stringify` / `structuredClone` of the doc | serialization on save only |
| Analytics | post-paint, idle |
| Recommendation compute | debounced, idle, abortable |
| Media processing / hashing | Web Worker |
| Regex over full document text | never on input; on idle if at all |
| Any `O(document)` traversal | forbidden outright |
| React `setState` / render | post-paint, coalesced |

### How the ban is enforced

Intention is not enforcement. `packages/dom/src/editor.test.ts` ("hot-path
guard") does this:

1. Install spies on `fetch`, `indexedDB.open`, and `JSON.stringify`.
2. Dispatch a real `beforeinput` at a real caret position.
3. Assert the character is on screen **and** that none of those were called to
   put it there.
4. Separately assert that subscriber notification and the `onOperations` hook —
   the seam persistence and sync attach to — have *not* fired until the
   post-paint scheduler is flushed.

Verified by breaking it on purpose: adding a `fetch("/autosave")` to the input
task, exactly as someone "just adding autosave" would, turns the guard red. That
is the difference between a documented rule and an enforced one.

## Why not React for this loop

Not a performance claim about React. A **control** claim:

- React's concurrent scheduler may yield between the state update and the
  commit. Correct for most UI; not something we want to own at 100 WPM.
- Reconciling the editable subtree costs work proportional to rendered blocks,
  not edited blocks. Virtualization helps and adds its own selection problems.
- Caret restoration has to be sequenced against the commit, so we would end up
  reaching around React with layout effects and refs anyway — paying React's
  costs while bypassing its model.

So React owns everything else, and the editable subtree is a single stable
element it mounts and never re-renders. The seam is one component, one ref, no
shared mutable state.

## Composition (IME) — the known hard part

`preventDefault()` on every input breaks IME, autocorrect, and some soft
keyboards, because composition needs the browser to own the DOM mid-word. That
is no longer the design for plain text — the browser owns it outright — but it
still applies to the structural input the editor does prevent.

Handling: `compositionstart` puts the editor in a `composing` state where we
**stop preventing default** and let the browser mutate the DOM. On
`compositionend` we read the resulting text back, reconcile it into a single
`InsertText` operation, and resume control.

Cost: during composition we lose per-keystroke operation granularity and the
latency measurement is the browser's, not ours. That is the correct tradeoff —
a composed word is one semantic edit anyway — but it is a real gap and it is
listed as a risk rather than buried.

## Cost model

For an insert into a document with `B` blocks, edited block of `S` spans:

| Step | Cost | Share of the task at 50K |
| --- | --- | --- |
| Adapter (`toOperations`) | `O(1)` | small |
| `apply` — locate block | `O(B)` linear scan, **position-dependent** | — |
| `apply` — rebuild spans | `O(S)` | — |
| `apply` — copy block array | `O(B)` reference copy | `apply` total ≈ 0.2 ms |
| DOM patch | `O(S)` for the edited block, `O(1)` blocks visited | ≈ 1.0 ms |
| **Selection restore** | `O(1)` — and the **largest single cost** | ≈ 0.5 ms |
| `buildSnapshot` — locate block again | `O(B)` linear scan | — |
| everything else in the task | | remainder of ≈ 4.5 ms P99 |

This table was previously three rows shorter and implied `apply` + patch were
the task. They are about a quarter of it. Two corrections worth stating
plainly, both from an independent audit:

- **Selection restore is `O(1)` and still the most expensive step.**
  `Selection.setBaseAndExtent` profiles as the single largest JS cost of a
  keystroke. Complexity class and cost are not the same thing, and listing only
  the former hid it.
- **The input task performs at least TWO `O(B)` scans**, not one. `apply`
  scans once (fixed at Milestone 2), and then `buildSnapshot` scans again to
  find the block under the caret. A third happens on every `selectionchange`.
  The claim "each operation now scans once" below is true of `apply` and false
  of the task.

### Measured

> Method: `apply()` compute only, in Node — **not** input→paint. 2000 iterations
> per cell, warmed. Node v25.3.0, Windows 11, `packages/core/dist`. This is a
> microbenchmark of one function, and it is not comparable to the latency
> targets in PERFORMANCE.md, which measure a whole input task in a browser.

| blocks | insert into **last** block | insert into **first** block |
| --- | --- | --- |
| 100 | 2.6 µs | 1.0 µs |
| 1 000 | 7.9 µs | 1.3 µs |
| 10 000 | 68 µs | 3.5 µs |
| 50 000 | 377 µs | 97 µs |

Two things this makes plain that the earlier "a few microseconds of `memcpy`"
estimate hid:

1. **The linear scan dominates, not the array copy.** The gap between the two
   columns is the `findIndex` walk. Editing the end of a long document costs
   far more than editing the start.
2. **10K blocks is already ~68 µs**, roughly 40% of a 60fps frame budget spent
   inside `apply` alone — well before the 50K this document previously treated
   as the danger zone.

An earlier version was ~2× worse again: `apply` ran the scan two to four times
per operation (`findBlockIndex`, then `getTextBlock` scanning again). That is
fixed; **`apply` now scans once** — though the input task as a whole still does
not, as noted above.

**Deferred, deliberately.** The remaining fix is a `Map<BlockId, index>` built
alongside `blocks`, which would make lookup `O(1)` and leave only the `O(B)`
reference copy. It is not built yet because it has a real cost — the map must be
rebuilt on every structural change, and `Document` is currently plain
serializable data with no derived state. Milestone 9 measures whether this shows
up in the P99 of a realistic document; if it does, the map (and possibly a
chunked persistent list) is the answer. Recording the ceiling now is the point —
it should be a known limit, not a discovery.
