# Testing Strategy

The prototype's credibility rests on behavior that is *checked*, not asserted in
prose. Each layer of the architecture has a corresponding class of test.

## 1. Unit — Vitest

Every operation, every state machine transition, every pure function in `core`.
Fast, no DOM, no network.

## 2. Property-based — the invariants examples miss

Using `fast-check`. These encode the guarantees from
[DOCUMENT-MODEL.md](./DOCUMENT-MODEL.md):

```
∀ doc, op:      apply(apply(doc, op).doc, inverse).doc  ≡  doc
∀ ops:          fold(apply, empty, ops)  is deterministic across runs
∀ doc:          deserialize(serialize(doc))  ≡  doc
∀ ops, k≤n:     undo^k then redo^k  ≡  identity
∀ doc, op:      apply does not mutate doc         (deep-freeze in tests)
∀ doc, op:      version increases by exactly 1
```

Generators produce structurally valid documents and operation sequences,
including the awkward cases hand-written tests skip: empty blocks, zero-length
inserts, marks at block boundaries, overlapping marks, multi-block ranges,
surrogate pairs.

## 3. Conformance fixtures — the cross-platform contract

JSON vectors in `packages/core/fixtures/`, executed by a generic runner. Same
files would be run by Swift and Kotlin clients. See
[CROSS-PLATFORM.md](./CROSS-PLATFORM.md). A fixture failure means one platform
drifted from the spec — the failing test names which.

## 4. Hot-path guard tests — the architecture's load-bearing test

**Built** — `packages/dom/src/editor.test.ts`, `describe('hot-path guard')`.

The ban list in [HOT-PATH.md](./HOT-PATH.md), mechanically enforced. It spies on
`fetch`, `indexedDB.open`, and `JSON.stringify`, dispatches a real `beforeinput`
at a real caret, then asserts the character reached the screen **and** that none
of those were called to put it there. Two companion tests assert that subscriber
notification and the `onOperations` hook — the seam persistence and sync attach
to — have not fired until the post-paint scheduler is flushed.

This is the most important test in the repo. Everything else verifies that the
code works; this verifies that the **architecture** still holds. Without it,
"we keep persistence off the typing path" degrades to a comment within a quarter.

The React-commit half of this arrives with §5.

## 5. React render accounting

**Built** — `apps/web/e2e/composer.spec.ts`, `describe('render accounting')`.

Components publish their render count as a DOM attribute, so the assertion
reads the same number a human reads off the toolbar. Measured in a real browser:

- typing 20 characters → **zero** toolbar re-renders
- moving out of bold text → the toolbar re-renders, and the Bold button unlights
- 40 keystrokes → the stats line (which legitimately shows a character count)
  updates far fewer than 40 times, because the post-paint scheduler coalesces

Both directions matter. "Zero re-renders" is trivially satisfiable by
subscribing to nothing, so the second assertion is what proves the subscription
is live. Verified by mutation: reverting the toolbar to the whole snapshot turns
the first test red.

## 6. Browser — Playwright

**Built** — `apps/web/e2e/`, **42 tests**, real Chromium. jsdom is
not a browser: it synthesizes `beforeinput` rather than deriving it from real
key events, and its Selection implementation is an approximation. Everything
here is a claim only a genuine input pipeline can check.

- typing produces the expected document
- Enter splits a block and typing continues in the new one
- Backspace at offset 0 merges into the previous block
- Ctrl+B produces a real `<strong>`
- undo/redo run through the operation log, not browser history
- backspace removes a whole emoji rather than half a surrogate pair
- the caret does not drift across many keystrokes
- no DOM the model cannot describe accumulates

**Planned**, with the milestone that makes each possible:

- **IME composition** — ✅ built, and it found a serious bug. Unit tests compose
  while mutating the DOM the way a browser does, and an e2e drives Chromium's
  genuine IME through CDP `Input.imeSetComposition`. Still untested:
  multi-candidate CJK selection, and real devices.
- **Recovery** — ✅ built. Type, reload, assert the draft comes back; assert
  recovery is repeatable across several reloads; assert text is not duplicated
  by a snapshot replaying operations it already contains.
- **Offline** — ✅ built. Drive the network dial to offline, keep editing,
  assert the backlog is visible and typing stays responsive; reconnect; assert
  replay and ack.
- **Lost-ack idempotency** — ✅ built, at the unit level against a server that
  genuinely deduplicates, and end-to-end through an intermittent profile.
- **Media interruption** — ✅ built. Fail at 60%, type during the failure and
  verify the character lands, resume, and assert the chunks re-sent equal the
  number the server actually lacked. The progress bar is sampled throughout:
  any dip below the interruption point fails, so "resumes near 60%" cannot be
  satisfied by an animation. Verified by mutation — restarting from zero
  reports `progress fell back to 0,0,30,30 from 50`.
- **Policy** — ✅ built. Select a community, assert its requirements appear,
  assert publish is blocked, then satisfy the requirement and assert it clears.
  The scheduling is asserted too, not just the output: typing mid-sentence must
  leave the scheduler in `idle` (dropping the debounce to 0 fails it), and
  typing must cause zero React re-renders of the panel.

## 7. Performance benchmarks

Not pass/fail assertions on absolute latency — those are machine-dependent and
would be flaky in CI. Instead:

- Deterministic seeded scenarios, JSON output ([PERFORMANCE.md](./PERFORMANCE.md)).
- `--compare` against a committed baseline; fail on regression beyond threshold.
- Run locally and in a fixed CI container for trend data.

Absolute targets are evaluated by a human on known hardware and recorded with
their conditions. A CI box's P99 is a number about the CI box.

## 8. Failure Lab as a test surface

The Failure Lab is not just a demo toy — its scenarios are driven by the same
seeded, deterministic profiles the Playwright tests use. Anything demoed by
hand is reproducible in CI, which is what keeps the demo from being the only
place a scenario has ever worked.

## 9. Mutation verification — the practice that actually finds things

**A test that has never failed is not known to work.** Before trusting any test
that guards something important, break the implementation on purpose and confirm
it goes red.

This is not a formality here. It has caught real problems three times:

| What was verified | What it found |
| --- | --- |
| `check-boundaries.mjs` | Confirmed it catches all three violation classes |
| Conformance runner | Confirmed it fails on a wrong expectation, not just on a crash |
| Patch property `P1` | Confirmed loosening the `sameShape` guard is caught |
| Patch property `P2` | Confirmed disabling the block-skip is caught |
| Hot-path guard | Confirmed a `fetch()` in the input task turns it red |
| **Scheduler tests** | **Found that deleting the entire MessageChannel hop passed all 11 tests** |
| **Purity property** | **Found that a live mutation bug passed, because the generator never reached that branch** |
| Persistence `P2` | Found the snapshot being written with a stale sequence, so recovery double-applied operations |
| Persistence e2e | Confirmed both unit and browser tests kill that same mutant |
| Sync deduplication | Confirmed removing the server's `opId` check turns P3 red |
| Sync in-flight tracking | **Found it was redundant — deleting it changed no test. Removed rather than kept for looking careful.** |

The last two are the point. Both were at 100% line coverage for the code in
question. **Coverage measures execution, not assertion** — a test can run a line
and assert nothing meaningful about it.

Practical rules that came out of those two incidents:

1. **Never assert only the absence of something generic.** `not.toThrow(TypeError)`
   also passes when the code throws a *different* error, or when the input that
   would trigger the bug is never generated. Pair it with a positive assertion —
   a JSON snapshot of the input, a recorded call, an exact value.
2. **Assert the mechanism, not just the outcome.** "The task ran asynchronously"
   is satisfied by any deferral. "The task ran after a `MessageChannel` post
   that happened after the frame callback" is satisfied by one.
3. **Check the generators reach the interesting states.** Instrument them and
   count. A property test over inputs that never include the edge case is a
   confident-looking no-op.

## 10. No timer guessing

`await new Promise(r => setTimeout(r, 0))` is **not** a synchronization barrier
for `MessagePort` delivery, microtasks, or animation frames. A scheduler test
written that way here failed roughly one run in twelve — and about one in three
under `--coverage`, where timing shifts.

Two acceptable approaches, in order of preference:

1. **Inject the async boundary** so the test drives it. `createPostPaintScheduler`
   accepts `postAfterFrame` precisely so its tests contain no timers at all.
2. **Wait on the condition, never on a duration** — `vi.waitFor(...)` — when the
   real mechanism is the thing under test.

A flaky test is worse than a missing one: it trains everyone to re-run the suite.

## Coverage philosophy

No coverage-percentage target and no CI threshold, for the reasons in §9. It is
used to answer "where have we not looked," never "how correct are we."

Current — **531 unit tests, 42 browser tests**:

| | Stmts | Branch |
| --- | --- | --- |
| All files | 90.6% | 89.6% |
| `dom/editor.ts` | 87.5% | **75.9%** |
| `media/manager.ts` | 93.5% | **60.4%** |

The two called out are the honest gaps, and both are named rather than averaged
away. `editor.ts` gained composition, reconciliation and delegation tests since
that number was first recorded and its statement coverage rose accordingly;
branch coverage fell, because the new code added branches faster than the tests
covered them. `manager.ts` covers the happy path and interrupt/resume well; the
exotic error combinations are thin.

`pnpm test:coverage` reports it. Excluded: test files, the test-only generators
in `testing/`, and the two pure `export *` barrels
(`packages/{core,dom}/src/index.ts`). Nothing else — the contracts-only packages
show up honestly at 0% rather than being hidden by a `**/index.ts` wildcard,
which is what an earlier version of the config did.

Where the effort goes:

- `core` — near-total, it is the specification.
- `react` — the claim the package exists for, asserted in both directions: a
  slice that did not change must not re-render, and a slice that did must.
- state machines (`sync`, `media`) — every transition, including invalid ones.
- adapters (`dom`, `persistence`) — integration-tested via Playwright, where
  their real dependencies exist; unit-mocking IndexedDB mostly tests the mock.

## Commands

```
pnpm test              unit + property + conformance
pnpm test:coverage     the above, with a coverage report
pnpm run typecheck     project references build
pnpm run check:boundaries   dependency-direction enforcement
pnpm run lint
pnpm e2e               Playwright, real Chromium (42 tests)
pnpm e2e:demo          just the 90-second demo, start to finish
pnpm bench             deterministic scenarios → bench/results/ (needs `pnpm dev`)
pnpm bench --compare   diff vs bench/baselines/; exit 1 regression, 2 inconclusive
pnpm run verify        boundaries + typecheck + lint + test (CI entry point)
                       does NOT run e2e or bench
```
