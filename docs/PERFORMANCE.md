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

`bench/baselines/` holds committed reference runs; `bench/results/` is
gitignored. `pnpm bench --compare` diffs current against baseline and fails on
regression beyond a threshold, so performance is a build property rather than a
periodic investigation.

## Rules for reporting

1. Never report a number that was not produced by a run.
2. Always state method (A or B), scenario, and environment.
3. Report distributions, not means.
4. If a target is missed, record it and explain — a missed target with an
   analysis is more useful than a passed one without conditions.
5. Absent metrics (e.g. `performance.memory` off Chromium) are reported as
   absent, never interpolated.

## Results

*(empty — no benchmark has been run. Populated at Milestone 6+.)*
