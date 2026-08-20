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

The ban list in [HOT-PATH.md](./HOT-PATH.md), mechanically enforced:

```ts
// spy: fetch, indexedDB.open, JSON.stringify, React commit hook
dispatchBeforeInput(editor, 'a')
// assert: zero calls to any of them before the post-paint scheduler runs
expect(fetchSpy).not.toHaveBeenCalled()
expect(idbSpy).not.toHaveBeenCalled()
expect(reactCommits).toBe(commitsBefore)
```

This is the most important test in the repo. Everything else verifies that the
code works; this verifies that the **architecture** still holds. Without it,
"we keep persistence off the typing path" degrades to a comment within a quarter.

## 5. React render accounting

```
type 50 characters → assert React commits ≤ bound
type plain text    → assert toolbar component did not re-render
change selection into bold text → assert toolbar DID re-render exactly once
```

Both directions matter: the second case proves the subscription is actually
wired, not just that everything is memoized into inertness.

## 6. Browser — Playwright

Real browser, real IndexedDB, real selection:

- **Typing correctness** — keyboard input produces the expected document; caret
  lands correctly; IME composition via CDP `Input.imeSetComposition`.
- **Recovery** — type, kill the page mid-flight, reopen, assert the draft
  including unflushed tail ops.
- **Offline** — `context.setOffline(true)`, keep editing, assert edits persist
  and queue; reconnect; assert replay and ack; assert no duplication.
- **Lost-ack idempotency** — deliver op, drop ack, force replay, assert the
  document has no duplicated text.
- **Media interruption** — fail at 60%, assert the editor is still interactive
  (type during the failure and verify the character lands), reconnect, assert
  resume near 60% rather than from 0.
- **Policy** — select a community, assert violations appear and publish blocks.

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

## Coverage philosophy

No coverage-percentage target. Targeted instead:

- `core` — near-total, it is the specification.
- state machines (`sync`, `media`) — every transition, including invalid ones.
- adapters (`dom`, `persistence`) — integration-tested via Playwright, where
  their real dependencies exist; unit-mocking IndexedDB mostly tests the mock.

## Commands

```
pnpm test              unit + property + conformance
pnpm run typecheck     project references build
pnpm run check:boundaries   dependency-direction enforcement
pnpm run lint
pnpm e2e               Playwright
pnpm bench             benchmark harness → bench/results/
pnpm run verify        boundaries + typecheck + lint + test (CI entry point)
                       does NOT run e2e or bench
```
