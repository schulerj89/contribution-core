/**
 * Aggregates every probe into one snapshot, and exports it as JSON.
 *
 * The contract this module enforces: **no number leaves here without its
 * method, its scenario, and its environment attached.** A P99 from a 1K-char
 * document and a P99 from a 100K-char document are different claims about
 * different systems, so a bare number is not reportable
 * (docs/PERFORMANCE.md, "Rules for reporting").
 */

import type { Distribution } from './ring-buffer.js';
import { DurationRecorder, InputLatencyProbe } from './latency-probe.js';
import {
  EventTimingProbe,
  FramePacingProbe,
  LongTaskProbe,
  readHeapBytes,
} from './platform-observers.js';
import type { LongTaskSummary, Observation } from './platform-observers.js';

/**
 * Which measurement produced a number. Every reported latency carries one.
 *
 *  A — rAF + post-message. Sub-millisecond, but measures neither the user's
 *      latency nor our compute cost (see latency-probe.ts). Relative signal.
 *  B — Event Timing API. The right quantity, rounded to 8ms. Sanity check only.
 */
export type LatencyMethod = 'A-raf-postmessage' | 'B-event-timing';

export interface DocumentShape {
  readonly chars: number;
  readonly blocks: number;
}

export interface MetricsSnapshot {
  readonly inputToPaint: Readonly<Record<LatencyMethod, Observation<Distribution>>>;
  readonly applyDuration: Distribution;
  readonly domPatchDuration: Distribution;
  /**
   * Deriving the caret and writing the DOM selection.
   *
   * Reported separately because it turned out to dominate the input task for
   * large inserts while `apply` and `patch` stayed near zero — see
   * docs/PERFORMANCE.md, Milestone 8.
   */
  readonly selectionDuration: Distribution;
  /**
   * The WHOLE synchronous input task: intent, apply, patch, selection restore.
   *
   * This is the number the "input task P99 < 2ms" target is stated over, and
   * until now nothing recorded it — the target was marked as passing on a
   * figure no run had produced, which PERFORMANCE.md's own rule #1 forbids.
   * `apply` + `patch` account for well under half of it.
   */
  readonly inputTaskDuration: Distribution;
  readonly longTasks: Observation<LongTaskSummary>;
  readonly jsHeapBytes: Observation<number>;
  readonly framePacing: { frames: number; dropped: number; expectedIntervalMs: number };
  readonly document: DocumentShape;
  readonly sampleCount: number;
  /** Nonzero means the distribution is missing samples. Surfaced, not hidden. */
  readonly droppedSamples: number;
  /**
   * Cost of instrumentation itself, in milliseconds per input.
   *
   * Reported because the observer effect is real: two `performance.now()` calls
   * and a ring-buffer write happen inside the task being measured. If this is
   * not small relative to the numbers above, the numbers above are suspect.
   */
  readonly probeOverheadMs: Distribution;
}

export interface CollectorOptions {
  readonly scheduleAfterPaint: (callback: () => void) => void;
  readonly now?: () => number;
  readonly view?: typeof globalThis;
}

export class MetricsCollector {
  private readonly methodA: InputLatencyProbe;
  private readonly methodB: EventTimingProbe;
  private readonly longTasks: LongTaskProbe;
  private readonly framePacing = new FramePacingProbe();
  private readonly applyDuration = new DurationRecorder();
  private readonly patchDuration = new DurationRecorder();
  private readonly selectionDuration = new DurationRecorder();
  private readonly taskDuration = new DurationRecorder();
  private readonly probeOverhead = new DurationRecorder(1024);
  private readonly now: () => number;
  private readonly view: typeof globalThis;

  private shape: DocumentShape = { chars: 0, blocks: 0 };

  constructor(options: CollectorOptions) {
    this.now = options.now ?? (() => performance.now());
    this.view = options.view ?? globalThis;
    this.methodA = new InputLatencyProbe({
      scheduleAfterPaint: options.scheduleAfterPaint,
      ...(options.now ? { now: options.now } : {}),
    });
    this.methodB = new EventTimingProbe(this.view);
    this.longTasks = new LongTaskProbe(this.view);
  }

  /** Inside the input task. Must stay allocation-free. */
  markInput(startedAt: number): void {
    this.methodA.markInput(startedAt);
  }

  recordApply(durationMs: number): void {
    this.applyDuration.record(durationMs);
  }

  recordSelection(durationMs: number): void {
    this.selectionDuration.record(durationMs);
  }

  recordPatch(durationMs: number): void {
    this.patchDuration.record(durationMs);
  }

  recordInputTask(durationMs: number): void {
    this.taskDuration.record(durationMs);
  }

  recordProbeOverhead(durationMs: number): void {
    this.probeOverhead.record(durationMs);
  }

  markFrame(timestamp: number): void {
    this.framePacing.markFrame(timestamp);
  }

  /** Off the hot path — the document is walked to count characters. */
  setDocumentShape(shape: DocumentShape): void {
    this.shape = shape;
  }

  snapshot(): MetricsSnapshot {
    return {
      inputToPaint: {
        'A-raf-postmessage':
          this.methodA.sampleCount === 0
            ? { available: false, value: null, reason: 'no input sampled yet' }
            : { available: true, value: this.methodA.distribution() },
        'B-event-timing': this.methodB.distribution(),
      },
      applyDuration: this.applyDuration.distribution(),
      domPatchDuration: this.patchDuration.distribution(),
      selectionDuration: this.selectionDuration.distribution(),
      inputTaskDuration: this.taskDuration.distribution(),
      longTasks: this.longTasks.summary(),
      jsHeapBytes: readHeapBytes(this.view),
      framePacing: this.framePacing.summary(),
      document: this.shape,
      sampleCount: this.methodA.sampleCount,
      droppedSamples: this.methodA.dropped,
      probeOverheadMs: this.probeOverhead.distribution(),
    };
  }

  reset(): void {
    this.methodA.reset();
    this.methodB.reset();
    this.longTasks.reset();
    this.framePacing.reset();
    this.applyDuration.reset();
    this.selectionDuration.reset();
    this.patchDuration.reset();
    this.taskDuration.reset();
    this.probeOverhead.reset();
  }

  dispose(): void {
    this.methodB.dispose();
    this.longTasks.dispose();
  }
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

export interface Environment {
  readonly userAgent: string;
  readonly platform: string;
  readonly hardwareConcurrency: number | null;
  readonly deviceMemoryGb: number | null;
  /** Only meaningful if the harness applied throttling; 1 means none applied. */
  readonly cpuThrottle: number;
  /**
   * Whether the metrics panel's 500ms poll was running during the measurement.
   *
   * Recorded because it is a real difference between two otherwise identical
   * runs — the panel re-render was a candidate cause for the unexplained P99
   * in Milestone 4, and a number taken with it off is not comparable to one
   * taken with it on.
   */
  readonly panelEnabled: boolean;
  readonly timestamp: string;
  readonly commit: string | null;
}

export interface MetricsReport {
  readonly schemaVersion: 1;
  readonly scenario: string;
  readonly environment: Environment;
  readonly snapshot: MetricsSnapshot;
  /**
   * Restated next to the results so a reader cannot see a number without also
   * seeing what it does and does not mean.
   */
  readonly methodNotes: Readonly<Record<LatencyMethod, string>>;
}

export const METHOD_NOTES: Readonly<Record<LatencyMethod, string>> = {
  'A-raf-postmessage':
    'Input handler start to the first task after the next frame. Sub-millisecond resolution. Measures NEITHER user-perceived latency NOR our compute cost: biased LOW versus the user (it excludes pre-handler browser time — measured ~half of method B) and biased HIGH versus our code (it includes the wait for the next vsync, ~8ms on a 60Hz display). Use only as a stable relative signal between commits on one machine.',
  'B-event-timing':
    'Browser-reported input to presentation, i.e. the true user-perceived quantity. Duration is rounded to 8ms, so it cannot resolve a 4ms target. Use only as a coarse sanity check on method A.',
};

export function captureEnvironment(
  options: {
    cpuThrottle?: number;
    commit?: string | null;
    timestamp: string;
    panelEnabled?: boolean;
  },
  view: typeof globalThis = globalThis,
): Environment {
  const navigatorLike = (view as { navigator?: Navigator & { deviceMemory?: number } }).navigator;
  return {
    userAgent: navigatorLike?.userAgent ?? 'unknown',
    platform: navigatorLike?.platform ?? 'unknown',
    hardwareConcurrency: navigatorLike?.hardwareConcurrency ?? null,
    deviceMemoryGb: navigatorLike?.deviceMemory ?? null,
    cpuThrottle: options.cpuThrottle ?? 1,
    panelEnabled: options.panelEnabled ?? true,
    // Passed in rather than read from a clock, so a report is reproducible and
    // this module stays testable without freezing time.
    timestamp: options.timestamp,
    commit: options.commit ?? null,
  };
}

export function buildReport(
  scenario: string,
  snapshot: MetricsSnapshot,
  environment: Environment,
): MetricsReport {
  return {
    schemaVersion: 1,
    scenario,
    environment,
    snapshot,
    methodNotes: METHOD_NOTES,
  };
}

/** Stable, diffable JSON so two commits can be compared numerically. */
export function serializeReport(report: MetricsReport): string {
  return JSON.stringify(report, null, 2);
}
