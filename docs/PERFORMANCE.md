# Performance: Measurement Before Targets

> **No measured results exist yet.** Milestone 1 is plan and structure. This
> document specifies *how* we will measure and *how results will be reported*.
> The "Results" section below is empty on purpose and will only ever be filled
> from `bench/results/*.json` produced by an actual run.

## Framing

"Zero perceived latency" is a perceptual goal, not `0ms`. The engineering
translation is: **the character is on screen in the frame the user expects it,
and the tail does not spike.**

That makes P99 and long-task count more important than P50. A P50 of 2ms with a
P99 of 90ms feels *worse* than a uniform 8ms, because the eye notices variance,
not averages. We therefore report full distributions, never a single number.

## Targets (goals, not claims)

```
P50 input→paint  <  4 ms
P95              <  8 ms
P99              < 16 ms
```

Meaningless without their conditions, so every number is tagged with:

```
{ scenario, documentChars, documentBlocks, browser, browserVersion,
  os, cpuThrottle, sampleCount, method, commit }
```

A P99 on a 1K-char document and a P99 on a 100K-char document are different
claims about different systems.

## How input→paint is measured

Neither available method is both precise and true, so we run both and report
both.

### Method A — rAF + post-message probe (high resolution, biased high)

```
beforeinput handler:  t0 = performance.now()
… mutation + DOM patch (synchronous) …
requestAnimationFrame(() => { port.postMessage(t0) })
message handler:      t1 = performance.now()   // runs after the frame commits
sample = t1 - t0
```

- **Resolution:** sub-millisecond (subject to `performance.now()` clamping, which
  is coarser in cross-origin-isolated-off contexts).
- **What it really measures:** input handler start → first task after the next
  frame is composited.
- **Bias:** high. It includes the gap between compositing and the message task,
  and it excludes browser-side time *before* our handler ran (hit-testing, event
  dispatch).
- **Good for:** comparing two commits. Regression detection. This is the primary
  metric precisely because its bias is roughly constant.

### Method B — Event Timing API (true-ish, coarse)

```js
new PerformanceObserver(list => …).observe({ type: 'event', durationThreshold: 0 })
// entry.startTime → entry.processingStart → entry.processingEnd → entry.duration
```

- **What it really measures:** hardware timestamp → presentation, i.e. what the
  user experiences. The honest ground truth.
- **Limit:** `duration` is **rounded to 8ms**. Useless for resolving a 4ms
  target, useful for catching a 40ms one.
- **Good for:** confirming Method A is not systematically lying, and for
  INP-style tail detection.

### The honest claim

Method A gives a precise number for a slightly-wrong quantity; Method B gives a
coarse number for the right quantity. **Together they bracket reality.** Any
claim from this repo names its method. We do not average them, and we do not
call either one "the" latency.

## Other instrumentation

| Metric | Source | Note |
| --- | --- | --- |
| Operation apply | `performance.now()` around `core.apply` | pure compute |
| DOM patch | around `DomRenderer.patch` | separates model from paint cost |
| React commits | Profiler `onRender` + a commit counter | answers "does 1 char = React work?" |
| Long tasks | `PerformanceObserver({type:'longtask'})` | >50ms blocking |
| Frame drops | rAF delta > 1.5 × frame budget | perceived jank |
| JS heap | `performance.memory` where available | Chromium-only; absence reported, not faked |
| Document size | core | every sample is tagged |
| Pending sync ops | sync queue | back-pressure visibility |

Collection uses a **preallocated ring buffer** of numbers (fixed capacity, no
object allocation per sample). A profiler that allocates on every keystroke
perturbs the thing it measures — and would show up in exactly the P99 we care
about.

## Performance HUD

Live overlay in `apps/web`, toggled with a keybinding:

```
input→paint   P50 / P95 / P99 / max      (Method A)   + Method B coarse
apply         P50 / P99
dom patch     P50 / P99
react commits total, per-keystroke ratio
long tasks    count, worst
doc           chars / blocks
sync          state, queue depth, last ack age
media         uploads, chunk progress
```

The per-keystroke React commit ratio is the one to watch. It is the direct
answer to *"does typing one character cause unnecessary React work?"* — and a
number the architecture has to keep near zero to justify itself.

## Benchmark harness

`packages/perf` — deterministic, seeded, headless-capable.

**Scenario matrix:** `{1K, 10K, 50K, 100K} chars × {steady typing, burst insert,
large paste, formatting burst, undo/redo burst, delete-heavy}` plus
`{no throttle, 4× CPU throttle}`.

Input is synthesized from a seeded PRNG so runs are comparable; a benchmark that
varies its own input cannot detect a 10% regression.

Output:

```json
{
  "commit": "…", "timestamp": "…", "method": "A|B",
  "environment": { "browser": "…", "os": "…", "cpuThrottle": 1 },
  "scenarios": [{
    "name": "steady-typing-10k",
    "documentChars": 10000, "samples": 2000,
    "inputToPaint": { "p50": null, "p95": null, "p99": null, "max": null },
    "apply": { "p50": null, "p99": null },
    "domPatch": { "p50": null, "p99": null },
    "reactCommits": null, "longTasks": null
  }]
}
```

**Built — Milestone 8.**

```
pnpm bench                    9 default scenarios → bench/results/
pnpm bench --full             the full 48-scenario matrix above
pnpm bench --compare          diff against bench/baselines/, exit 1 on regression
pnpm bench --update-baseline  overwrite the committed baseline
pnpm bench --no-panel         run with the metrics panel's 500ms poll disabled
pnpm bench --scenario <name>  one scenario
```

Requires a dev server (`pnpm dev`): the driver needs `window.__bench`, which is
installed only in dev builds, because a global that can replace the user's
document has no business in a production bundle. If the hook is missing the run
fails loudly rather than benchmarking the 2-block starter document and labelling
it 50K.

### What is gated, and what is deliberately not

The gate runs on `apply`, `domPatch` and `inputTask`. **Input→paint cannot fail
a build.** Method A's P50 is ~8.3ms of vsync wait plus ~0.5ms of us, and method
B is rounded to 8ms; gating on either builds a CI check that mostly measures the
display's refresh rate. A flaky gate is worse than no gate, because it teaches
people to re-run until green.

Each threshold carries **both** a ratio and an absolute floor, and a metric must
exceed both. Chromium clamps `performance.now()` to 0.1ms, so a P99 moving
0.1 → 0.2ms is "+100%" and means nothing.

**The floors were guessed first, and the first `--compare` against a fresh
baseline failed on noise** — exactly the flakiness the paragraph above warns
about. They were re-derived from measurement instead: eleven repeat runs at one
commit on one machine, worst observed spread per metric.

| Metric | Worst observed run-to-run spread | Floor |
| --- | --- | --- |
| `apply.p50` | 0.10ms | 0.3ms |
| `apply.p99` | 1.10ms | 1.5ms |
| `domPatch.p50` | 0.10ms | 0.3ms |
| `domPatch.p99` | 0.30ms | 0.5ms |
| `inputTask.p50` | 2.90ms | 3.5ms |
| `inputTask.p99` | 3.00ms | 3.5ms |

`inputTask` is far noisier than its own components because `large-paste` grows
the document while measuring it. The tight floors on `apply` and `domPatch` are
where the gate's resolution actually comes from; `inputTask` is a coarse
backstop for a cost that appears in neither.

Three verdicts, not two. A comparison that could not be *made* — missing
scenario, fewer than 30 samples, or a different machine — is `inconclusive`
(exit 2), never `pass`. **Latency baselines are machine properties**: the
committed baseline was taken on 24 cores under Windows, and running `--compare`
against it elsewhere reports `inconclusive` rather than inventing a verdict. CI
needs its own baseline from its own container.

Verified in both directions, after retuning: three consecutive `--compare` runs
against the committed baseline all returned `PASS` (exit 0), and a deliberate
**1ms** stall injected into `apply()` — half the size of the first test — was
caught in 6 of 9 scenarios and exited 1. The gate resolves a 0.5ms shift in
`apply.p50` while staying immune to the noise measured above.

## Rules for reporting

1. Never report a number that was not produced by a run.
2. Always state method (A or B), scenario, and environment.
3. Report distributions, not means.
4. If a target is missed, record it and explain — a missed target with an
   analysis is more useful than a passed one without conditions.
5. Absent metrics (e.g. `performance.memory` off Chromium) are reported as
   absent, never interpolated.

## Results

### Milestone 4 — first measurements

> **Method:** A (rAF + post-message) and B (Event Timing), both live in the app.
> Chromium via Playwright, Windows 11, 24 cores, **no CPU throttling**, 60Hz.
> 150 samples per scenario, typed at ~10ms intervals at the END of the document
> (worst case for block lookup). These are one machine, one run, unthrottled —
> a trend signal, not a specification.

| Scenario | A P50 | A P95 | A P99 | B P50 | `apply()` P99 | patch P99 |
| --- | --- | --- | --- | --- | --- | --- |
| 1K chars / 3 blocks | 8.9 | 31.6 | 52.6 | 16 | 0.2 | 0.2 |
| 10K chars / 25 blocks | 10.8 | 32.4 | 48.5 | 16 | 0.2 | 0.5 |
| 50K chars / 125 blocks | 10.8 | 17.2 | 48.9 | 16 | 0.2 | 1.0 |

All figures in milliseconds. Chromium clamps `performance.now()` to **0.1ms**,
so a reported `0.00` means *below timer resolution*, not zero.

### What this says

**1. Our own work is not the problem.** `apply()` is at or below timer
resolution even at 50K chars, and the DOM patch reaches only 1.0ms at P99 with
125 blocks. The whole synchronous input task is comfortably under 1ms. The
architecture's central bet — block-local offsets, structural sharing, skip
untouched blocks — is doing what it was supposed to.

**2. The P50 is dominated by waiting for the next frame, not by us.** The
minimum observed sample is **0.8ms** — a keystroke that happened to land just
before a vsync. On a 60Hz display, an input arriving at a uniformly random point
in the frame waits ~8.3ms on average for the next composite. A P50 of 8.9ms is
therefore ≈ 8.3ms of frame quantization + ≈ 0.5ms of our work.

**3. Therefore the stated P50 target was not physically meaningful.** "P50
input→paint < 4ms" cannot be achieved on a 60Hz display measured from a random
input phase, by any editor, because the expected wait for vsync alone exceeds
it. That was a specification error in Milestone 1, not a performance failure.
Revised targets are below.

**4. The P99 of ~50ms is real and unexplained.** ~3 frames. It is in tension
with the frame-pacing probe, which reports **zero** dropped frames over the same
period. Candidate causes not yet distinguished: input delivery latency before
our handler, Playwright's synthetic key pacing, the 500ms metrics-panel
re-render, GC. **Open — Milestone 8 investigates with the proper harness.**
No claim is made about it until then.

> **Answered in Milestone 8 (below).** The panel re-render is ruled out by
> measurement, and method B plus the frame-pacing and long-task probes agree
> that nothing took 50ms to reach the screen. The tail is a property of method
> A. This paragraph is left as written because it was the honest state of the
> question at Milestone 4.

### Milestone 8 — the benchmark harness, and what it found

> **Method:** deterministic seeded input through the real input pipeline,
> Chromium via Playwright, Windows 11, 24 cores, 60Hz. 40 warm-up inputs
> discarded before measuring. Commit `550f9c7`. Metrics panel enabled.
> One machine, one run.

| Scenario | n | apply P50/P99 | patch P50/P99 | selection P50/P99 | task P50/P99 |
| --- | --- | --- | --- | --- | --- |
| `steady-typing-1k` | 200 | 0.00 / 0.10 | 0.00 / 0.00 | **0.00 / 0.00** | 0.00 / 0.20 |
| `steady-typing-10k` | 200 | 0.00 / 0.10 | 0.00 / 0.00 | **0.00 / 0.00** | 0.00 / 0.20 |
| `steady-typing-50k` | 200 | 0.00 / 0.10 | 0.00 / 0.00 | **0.00 / 0.00** | 0.00 / 0.20 |
| `burst-insert-10k` | 200 | 0.00 / 0.10 | 0.00 / 0.00 | **0.00 / 0.00** | 0.00 / 0.20 |
| `large-paste-10k` | 40 | 0.00 / 0.10 | 0.00 / 0.00 | **0.00 / 0.00** | 0.00 / 0.10 |
| `formatting-burst-10k` | 60 | 0.00 / 0.20 | 0.10 / 0.60 | **0.40 / 3.20** | 0.50 / 3.60 |
| `undo-redo-burst-10k` | 200 | 0.00 / 0.30 | 0.00 / 0.20 | **0.00 / 0.60** | 0.20 / 0.90 |
| `delete-heavy-10k` | 200 | 0.00 / 0.20 | 0.00 / 0.00 | **0.00 / 0.00** | 0.00 / 0.20 |
| `steady-typing-10k-4x` | 200 | 0.00 / 0.20 | 0.00 / 0.00 | **0.00 / 0.00** | 0.10 / 0.30 |

All milliseconds. `0.00` means *below timer resolution*, not zero.

> **Superseded by Milestone 14 for text input.** Plain typing is now performed
> by the browser and reconciled afterwards (TRADEOFFS §2), so `patch` and
> `selection` are zero on those rows — the browser does both. The caret-restore
> finding still holds for everything the editor still owns: `formatting-burst`
> below spends **0.40ms of its 0.50ms task** restoring the selection.
>
> Note what did NOT change: Method B, the browser-reported user-perceived
> latency, is identical at **16ms P50 / 24ms max**. Our measured cost fell
> because we stopped doing the work, not because the work got faster.

#### 1. The input task is dominated by SELECTION RESTORE, not by apply or patch

This is the harness's main finding, and it revises what Milestone 4 concluded.

`selectionDuration` did not exist before this milestone. It was added because
the first `large-paste` run reported a **5.8ms input task** whose `apply` and
`patch` together accounted for **0.1ms** — 98% of the task was unattributed, and
an unattributed majority makes "our own work is not the problem" unfalsifiable.

With the probe added, the answer is unambiguous: **deriving the caret and
writing the DOM selection is the largest component of the input task in every
scenario**, and for a large paste it is 3.20ms of a 3.30ms task — 97%.

Milestone 4 said "our own work is not the problem" on the strength of `apply`
and `patch`. That was measuring two of the three things we do. The corrected
statement: *the document mutation and the DOM patch are essentially free; the
cost of a keystroke is putting the caret back.* Both parts still fit comfortably
in a frame for typing — but only one of them was ever being watched.

#### 2. The unexplained ~50ms P99 is not a user-visible stall

Milestone 4 left this open with four candidates. Two are now answered.

**The metrics panel is ruled out.** Two runs with `--no-panel` gave a method A
P99 of **48.6ms and 47.9ms**, against **48.9ms** with the panel on. No effect.

**Method B disagrees with method A at the tail, and B is the one that describes
the user.** Across every run, B reports a P99 and a *maximum* of **24ms**, while
A reports a P99 near 49ms and a max of 65ms. Over the same period the frame-pacing
probe reports **zero dropped frames** and the long-task observer reports **zero
long tasks**. Under 4× CPU throttling the two diverge further — A's P99 reaches
112ms while B's max stays at 24ms.

Three independent signals (B, frame pacing, long tasks) agree that nothing took
50ms to reach the screen. The conclusion is that **method A's tail is a property
of method A**, not of the editor: it measures to the first task after the next
frame, so it absorbs any delay in the task queue — including the automation's
own CDP traffic — that never delays presentation.

The remaining untested candidate is Playwright's synthetic key pacing, which is
the same explanation from the other side. **No claim is made that a human would
see this tail; the evidence says they would not.** What is claimed is narrower
than Milestone 4's framing: method A is a relative signal between commits on one
machine, and its absolute tail should not be quoted as user-perceived latency.

#### 3. Undo and redo had never been measured

`undo-redo-burst` reported exactly the sample count of its setup typing. Undo
and redo arrive via `keydown` rather than `beforeinput`, so they never went
through the instrumented path — the scenario was reporting the latency of the
typing that set it up. They are now measured like any other input, which is how
`apply.p99` of 0.70ms for undo (against 0.10ms for typing) became visible:
replaying a coalesced entry's inverses costs more than applying one operation.

### Milestone 7: what React would have cost

The prototype's headline architectural claim is that React should not own the
typing loop. Milestone 7 measured the counterfactual rather than continuing to
assert it: React committing a one-character change to a whole document, forced
synchronously with `flushSync` so the figure is React's work and not a frame
wait.

| Document | React commit p50 | p99 |
| --- | --- | --- |
| 3 blocks / 1.1K chars | 0.0 ms | 0.2 ms |
| 25 blocks / 9K | 0.1 ms | 0.6 ms |
| 125 blocks / 46K | 0.3 ms | 0.5 ms |
| 250 blocks / 92K | 0.6 ms | 1.0 ms |

Our own DOM patch at the same sizes is 0.2–1.0 ms p99. **React is the same order
of magnitude, and at 125 blocks it is faster in this comparison.** The
performance premise for bypassing it is not supported; what remains is a
scheduling and caret-ownership argument, restated in TRADEOFFS §3.

Two things not to overread: the React tree here is flat `<p>{text}</p>` with no
marks, and `flushSync` deliberately bypasses React's scheduler — which is the
part of the argument that does survive.

The subscription work itself is measured separately, in the browser: typing 20
characters causes **zero** toolbar re-renders, and moving out of bold text
causes exactly one. Both are Playwright assertions against a render counter the
component publishes, and both fail if the selector is removed.

### Correction: Method A is biased LOW, not high

This document previously asserted that Method A is "biased **high**" because it
includes the gap between compositing and the post-frame task. The measurement
contradicts that:

```
Method A P50   8.9 – 10.8 ms     (our handler start → after next frame)
Method B P50   16 ms             (hardware timestamp → presentation)
```

Method A reports roughly **half** what Method B does. The reason is the other
half of the bias, which the original note mentioned but underweighted: A starts
at *our handler*, so it excludes everything the browser did first — hit testing,
event dispatch, IME arbitration. That exclusion is larger than the
compositing-to-task gap it adds.

So, precisely:

- **A is biased low relative to what the user experiences**, because it misses
  pre-handler browser time.
- **A is biased high relative to what our code costs**, because it includes the
  wait for vsync.
- **A measures neither.** Its value is as a *stable relative signal* between two
  commits on one machine.

Method B remains the honest quantity and remains too coarse (8ms buckets) to
grade a single-digit target. They bracket reality; they are still never averaged.

### Targets, and the one we are missing

```
Input task (the whole synchronous span)   P99 < 4 ms  (~25% of a 60Hz frame)
input→paint, Method A                     P50 < 1 frame + 2 ms
                                          P99 < 2 frames
```

### Milestone 6 correction: the input-task target was marked ✓ on a number nobody had measured

This section previously read *"Input task P99 < 2 ms ← we control this,
currently ~1 ms ✓"*. Two things were wrong with that, both found by an
independent audit:

1. **Nothing in the repo recorded the input task duration.** The editor produced
   `InputTiming.taskMs` and the app dropped it on the floor, keeping only
   `applyMs` and `patchMs`. So the figure the target was stated over had never
   been produced by a run — a direct violation of rule #1 below. It is now
   recorded, exported, and shown in the metrics panel.
2. **The ~1 ms figure was a P50 presented as a P99.**

Measured, with `taskMs` now actually recorded — Chromium via Playwright,
Windows 11, unthrottled, Vite dev server (unminified React development build),
150 samples per scenario typed at the END of the document, sync set to offline
so only editor work is included:

| Scenario | task P50 | P95 | **P99** | max | `apply()` P99 | patch P99 |
| --- | --- | --- | --- | --- | --- | --- |
| 1K chars / 3 blocks | 0.4 | 2.1 | **2.5** | 3.0 | 0.3 | 0.4 |
| 10K / 25 blocks | 1.2 | 2.5 | **2.9** | 3.3 | 0.2 | 0.5 |
| 50K / 125 blocks | 3.3 | 4.0 | **4.5** | 5.0 | 0.2 | 1.0 |

**The old 2 ms target is missed at every size.** It is restated above as 4 ms
rather than quietly deleted, and 50K still exceeds it.

Two things that framing gets wrong, though, and they matter:

- **`apply` + `patch` are only ~1.2 ms of the 4.5 ms P99 at 50K.** The rest is
  in selection restore, intent construction, and snapshot building — none of
  which the cost model in HOT-PATH.md listed. The largest single cost of a
  keystroke is `Selection.setBaseAndExtent`, which that document describes as
  `O(1)`. It is `O(1)`, and it is still the most expensive step.
- **Zero dropped frames and zero long tasks were observed in every scenario**,
  including 100K. A 4.5 ms task is ~27% of a 60 Hz frame. So the honest reading
  is that the original 2 ms was an arbitrary number rather than a budget derived
  from anything, and the code is comfortably inside the frame it has to fit in.

Stating the budget in *frames* rather than milliseconds also keeps it meaningful
on 120 Hz hardware, where a fixed figure would flatter a bad result.
