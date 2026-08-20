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
│  1. preventDefault()
│       We own the mutation. The browser's default contenteditable behavior
│       would produce DOM we did not model and cannot invert.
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

Intention is not enforcement. Milestone 4 adds `hot-path.guard.test.ts`:

1. Install spies on `fetch`, `indexedDB.open`, `JSON.stringify`, and the React
   commit hook.
2. Dispatch a realistic `beforeinput`.
3. Assert **zero** calls before the post-paint scheduler runs.

If someone adds an innocuous `await save()` to the input handler, this test goes
red. That is the difference between a documented rule and an enforced one.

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

`preventDefault()` on every input breaks IME, autocorrect, and some Android
soft keyboards, because composition needs the browser to own the DOM mid-word.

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

| Step | Cost |
| --- | --- |
| Adapter | `O(1)` |
| `apply` | `O(S)` span rebuild + `O(B)` block-array reference copy |
| DOM patch | `O(S)` for the edited block, `O(1)` blocks visited |
| Selection restore | `O(1)` |

The `O(B)` reference copy is the known ceiling (ARCHITECTURE §13.6). At 1K
blocks it is a few microseconds of `memcpy`. At 50K blocks it is measurable, and
if Milestone 7 shows it in the P99, the answer is a chunked persistent list. We
are not paying that complexity before the benchmark asks for it.
