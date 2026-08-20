/**
 * @contribution/perf — instrumentation and benchmark harness.
 *
 * A leaf package. `core` does not import it; instead perf injects a CoreProbe
 * into core (see @contribution/core instrumentation.ts). A core that imported
 * its own profiler could not be benchmarked honestly.
 *
 * Milestone 1 ships the ring buffer (implemented and tested) plus contracts.
 * Collection lands in Milestone 4, the harness in Milestone 6.
 */

export * from './ring-buffer.js';

import type { Distribution } from './ring-buffer.js';

// ---------------------------------------------------------------------------
// Input → paint measurement
// ---------------------------------------------------------------------------

/**
 * Two methods, because neither is both precise and true. See
 * docs/PERFORMANCE.md for the full argument.
 *
 *  A — rAF + post-message probe. Sub-millisecond resolution; measures
 *      "handler start → first task after the next frame", which is biased HIGH
 *      and excludes pre-handler browser time. Primary metric for regression
 *      detection precisely because its bias is roughly constant.
 *
 *  B — Event Timing API. Browser-reported input→presentation, i.e. the honest
 *      ground truth, but `duration` is rounded to 8ms — useless for resolving a
 *      4ms target, useful for catching a 40ms one.
 *
 * They bracket reality. We never average them, and we never call either one
 * "the" latency.
 */
export type LatencyMethod = 'A-raf-postmessage' | 'B-event-timing';

export interface LatencySample {
  readonly method: LatencyMethod;
  readonly durationMs: number;
  readonly documentChars: number;
  readonly documentBlocks: number;
}

export interface InputLatencyProbe {
  /** Call at the very start of the input handler. */
  markInputStart(timestamp: number): void;
  /** Schedules the post-paint completion for method A. */
  markAfterMutation(): void;
  distribution(method: LatencyMethod): Distribution;
  reset(): void;
}

// ---------------------------------------------------------------------------
// Metrics surface
// ---------------------------------------------------------------------------

export interface MetricsSnapshot {
  readonly inputToPaintA: Distribution;
  readonly inputToPaintB: Distribution;
  readonly applyDuration: Distribution;
  readonly domPatchDuration: Distribution;
  /** The direct answer to "does typing one character cause React work?" */
  readonly reactCommits: number;
  readonly reactCommitsPerKeystroke: number;
  readonly longTaskCount: number;
  readonly longTaskWorstMs: number;
  readonly droppedFrames: number;
  /** Absent off Chromium. Reported as null, never interpolated. */
  readonly jsHeapBytes: number | null;
  readonly documentChars: number;
  readonly documentBlocks: number;
  readonly pendingSyncOps: number;
  readonly pendingUploadChunks: number;
}

export interface MetricsCollector {
  snapshot(): MetricsSnapshot;
  /** Throttled for the HUD — the HUD must not become its own hot path. */
  subscribe(listener: (snapshot: MetricsSnapshot) => void, intervalMs: number): () => void;
  reset(): void;
}

// ---------------------------------------------------------------------------
// Benchmark harness
// ---------------------------------------------------------------------------

export type ScenarioKind =
  | 'steady-typing'
  | 'burst-insert'
  | 'large-paste'
  | 'formatting-burst'
  | 'undo-redo-burst'
  | 'delete-heavy';

export interface BenchmarkScenario {
  readonly name: string;
  readonly kind: ScenarioKind;
  readonly documentChars: number;
  readonly samples: number;
  /** Seeded PRNG input: a benchmark that varies its own input cannot detect a
   *  10% regression. */
  readonly seed: number;
  readonly cpuThrottle: number;
}

export interface BenchmarkEnvironment {
  readonly browser: string;
  readonly browserVersion: string;
  readonly os: string;
  readonly cpuThrottle: number;
  readonly commit: string;
  readonly timestamp: string;
}

/**
 * Every result carries its conditions. A P99 on a 1K-char document and a P99 on
 * a 100K-char document are different claims about different systems, so a
 * number without its scenario is not reportable.
 */
export interface BenchmarkResult {
  readonly scenario: BenchmarkScenario;
  readonly environment: BenchmarkEnvironment;
  readonly inputToPaint: Record<LatencyMethod, Distribution>;
  readonly apply: Distribution;
  readonly domPatch: Distribution;
  readonly reactCommits: number;
  readonly longTasks: number;
}

export interface BenchmarkReport {
  readonly environment: BenchmarkEnvironment;
  readonly results: readonly BenchmarkResult[];
}

/** Regression threshold for `pnpm bench --compare` against bench/baselines/. */
export const REGRESSION_THRESHOLD_PERCENT = 15;
