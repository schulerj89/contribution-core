/**
 * Method A — the high-resolution input→paint probe.
 *
 * Takes `t0` when the input handler starts, then takes `t1` in a task that runs
 * after the next frame is composited.
 *
 * WHAT THIS ACTUALLY MEASURES, precisely: "input handler start → first task
 * after the next frame". That is **not** input→photon, and it is not our
 * compute cost either:
 *
 *   - Biased LOW versus the user, because it starts at OUR handler and so
 *     excludes hit testing, event dispatch, and IME arbitration. Measured
 *     against method B, this exclusion is worth roughly half the total.
 *   - Biased HIGH versus our code, because it includes the wait for the next
 *     vsync — ~8ms on average on a 60Hz display, against ~0.5ms of actual work.
 *
 * It is useful as a STABLE RELATIVE SIGNAL between two commits on one machine,
 * and for nothing else. Method B (platform-observers.ts) is the honest-but-coarse
 * cross-check. See the correction in docs/PERFORMANCE.md.
 *
 * Never reported without its method label. See docs/PERFORMANCE.md.
 *
 * DEPENDENCIES ARE INJECTED. `scheduleAfterPaint` is supplied by the caller
 * rather than implemented here, for two reasons: the rAF+MessageChannel
 * mechanism already exists in @contribution/dom and perf may not import a peer
 * package (docs/ARCHITECTURE.md §1); and injection means these tests contain no
 * timers, which is what stopped the scheduler suite being flaky.
 */

import { RingBuffer, summarize } from './ring-buffer.js';
import type { Distribution } from './ring-buffer.js';

export interface LatencyProbeOptions {
  /** Runs a callback after the next paint. Required — see the note above. */
  readonly scheduleAfterPaint: (callback: () => void) => void;
  readonly now?: () => number;
  readonly capacity?: number;
  /**
   * Ceiling on inputs awaiting a single paint. Sized for a burst of very fast
   * typing within one frame; overflow is counted, never silently discarded.
   */
  readonly maxPendingPerFrame?: number;
}

const DEFAULT_CAPACITY = 4096;
const DEFAULT_MAX_PENDING = 64;

export class InputLatencyProbe {
  private readonly samples: RingBuffer;
  /** Preallocated: the hot path must not allocate to record a sample. */
  private readonly pending: Float64Array;
  private readonly now: () => number;
  private readonly scheduleAfterPaint: (callback: () => void) => void;

  private pendingCount = 0;
  private awaitingPaint = false;
  private droppedCount = 0;

  constructor(options: LatencyProbeOptions) {
    this.samples = new RingBuffer(options.capacity ?? DEFAULT_CAPACITY);
    this.pending = new Float64Array(options.maxPendingPerFrame ?? DEFAULT_MAX_PENDING);
    this.now = options.now ?? (() => performance.now());
    this.scheduleAfterPaint = options.scheduleAfterPaint;
  }

  /**
   * Call at the very start of the input handler, inside the input task.
   *
   * Allocation-free by construction: one array store, one integer increment,
   * and at most one closure-free scheduler call per frame. A profiler that
   * allocates on every keystroke perturbs exactly the P99 tail it is measuring.
   */
  markInput(startedAt: number): void {
    if (this.pendingCount < this.pending.length) {
      this.pending[this.pendingCount] = startedAt;
      this.pendingCount += 1;
    } else {
      this.droppedCount += 1;
    }

    if (this.awaitingPaint) return;
    this.awaitingPaint = true;
    this.scheduleAfterPaint(this.onPainted);
  }

  /**
   * Every input still pending when the frame lands is painted by that frame, so
   * each gets its own sample against the same `t1`.
   *
   * Recording only the most recent one would UNDERSTATE latency: when three
   * keystrokes land in one frame, the first waited longest, and that is the
   * sample that matters.
   */
  private onPainted = (): void => {
    const t1 = this.now();
    const count = this.pendingCount;
    this.pendingCount = 0;
    this.awaitingPaint = false;
    for (let i = 0; i < count; i += 1) {
      this.samples.push(t1 - (this.pending[i] as number));
    }
  };

  distribution(): Distribution {
    return summarize(this.samples.toArray());
  }

  get sampleCount(): number {
    return this.samples.size;
  }

  /** Inputs that overflowed the per-frame ceiling. Reported, never hidden —
   *  a nonzero value means the distribution is missing samples. */
  get dropped(): number {
    return this.droppedCount;
  }

  reset(): void {
    this.samples.clear();
    this.pendingCount = 0;
    this.droppedCount = 0;
    this.awaitingPaint = false;
  }
}

/**
 * A simple duration accumulator for work measured entirely within one task —
 * `apply()` and the DOM patch.
 *
 * Deliberately not wired into `core`: measurement happens at the CALL SITE, in
 * the editor. An earlier design had core accept an injected probe, which meant
 * core carrying an instrumentation seam it could not actually use — `apply` is
 * a pure function with no parameter to thread a probe through. Measuring at the
 * call site keeps core free of the concept entirely.
 */
export class DurationRecorder {
  private readonly samples: RingBuffer;

  constructor(capacity = DEFAULT_CAPACITY) {
    this.samples = new RingBuffer(capacity);
  }

  record(durationMs: number): void {
    this.samples.push(durationMs);
  }

  distribution(): Distribution {
    return summarize(this.samples.toArray());
  }

  get sampleCount(): number {
    return this.samples.size;
  }

  reset(): void {
    this.samples.clear();
  }
}
