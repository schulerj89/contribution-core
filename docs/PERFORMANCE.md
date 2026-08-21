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

**Not built yet — Milestone 8.** `pnpm bench` currently exits with a message
saying so; it previously failed with a module-not-found error while this
document described it as though it worked.

When it lands: `bench/baselines/` holds committed reference runs,
`bench/results/` is gitignored, and `pnpm bench --compare` diffs current against
baseline and fails on regression beyond a threshold — making performance a build
property rather than a periodic investigation.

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
