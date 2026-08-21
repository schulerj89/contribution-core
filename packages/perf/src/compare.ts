/**
 * Baseline comparison: turning measurements into a build verdict.
 *
 * ## What is gated, and what is deliberately not
 *
 * The gate runs on **our compute** — `apply`, `domPatch`, `inputTask` — and NOT
 * on input→paint. That is the important decision in this file.
 *
 * Method A's P50 is ~8.9ms of which ~8.3ms is waiting for the next vsync
 * (docs/PERFORMANCE.md). Method B is rounded to 8ms by the browser. Gating on
 * either would produce a CI check that mostly measures the display's refresh
 * rate and the machine's mood, and a flaky gate is worse than no gate: it
 * teaches people to re-run until green, which is how a real regression gets
 * merged.
 *
 * The compute metrics are sub-millisecond, are the thing the architecture
 * actually claims to control, and move only when the code moves. Input→paint is
 * still reported in full — it is just not allowed to fail a build.
 *
 * ## Why a ratio alone is not enough
 *
 * Chromium clamps `performance.now()` to 0.1ms. At that resolution a P99 going
 * from 0.1ms to 0.2ms is "+100%" and means nothing at all. Every threshold
 * therefore carries an absolute floor as well as a ratio, and a metric must
 * exceed BOTH to count as a regression.
 */

import type { Distribution } from './ring-buffer.js';
import type { MetricsReport } from './collector.js';

/** Metrics eligible to fail a build. See the note above on why this list is
 *  short and why input→paint is not on it. */
export type GatedMetric = 'apply' | 'domPatch' | 'inputTask';

export interface Threshold {
  readonly metric: GatedMetric;
  readonly statistic: 'p50' | 'p99';
  /** Regression if current > baseline * maxRatio … */
  readonly maxRatio: number;
  /** … AND current - baseline > minAbsoluteMs. Both, never either. */
  readonly minAbsoluteMs: number;
}

/**
 * Defaults, set from MEASURED run-to-run variance rather than from taste.
 *
 * The first version of this table was guessed, and the very first `--compare`
 * against a fresh baseline failed on noise — the precise flakiness the comment
 * above warns about. So the floors were derived instead: eleven repeat runs on
 * one machine at one commit, worst observed spread per metric:
 *
 *   apply.p50      0.10ms      domPatch.p50   0.10ms      inputTask.p50  2.90ms
 *   apply.p99      1.10ms      domPatch.p99   0.30ms      inputTask.p99  3.00ms
 *
 * Each floor sits above its metric's worst observed spread, so noise alone
 * cannot trip the gate. `inputTask` is much noisier than its parts because
 * `large-paste` grows the document as it measures it; the tight floors on
 * `apply` and `domPatch` are what actually give the gate its resolution, and
 * `inputTask` is a coarse backstop for costs that appear in neither.
 *
 * P99 gets a looser ratio than P50 because one GC pause in a 200-sample run
 * moves it and nothing is wrong. Re-derive these if the hardware changes.
 */
export const DEFAULT_THRESHOLDS: readonly Threshold[] = [
  { metric: 'apply', statistic: 'p50', maxRatio: 1.5, minAbsoluteMs: 0.3 },
  { metric: 'apply', statistic: 'p99', maxRatio: 2.0, minAbsoluteMs: 1.5 },
  { metric: 'domPatch', statistic: 'p50', maxRatio: 1.5, minAbsoluteMs: 0.3 },
  { metric: 'domPatch', statistic: 'p99', maxRatio: 2.0, minAbsoluteMs: 0.5 },
  { metric: 'inputTask', statistic: 'p50', maxRatio: 1.5, minAbsoluteMs: 3.5 },
  { metric: 'inputTask', statistic: 'p99', maxRatio: 2.0, minAbsoluteMs: 3.5 },
];

/** Below this, a distribution is not a distribution. */
export const MIN_SAMPLES_FOR_VERDICT = 30;

export interface MetricDelta {
  readonly scenario: string;
  readonly metric: GatedMetric;
  readonly statistic: 'p50' | 'p99';
  readonly baselineMs: number;
  readonly currentMs: number;
  readonly deltaMs: number;
  /** Infinity when the baseline was 0 — reported, not silently dropped. */
  readonly ratio: number;
  readonly isRegression: boolean;
}

export type ComparisonProblem =
  | { readonly kind: 'scenario-missing-from-current'; readonly scenario: string }
  | { readonly kind: 'scenario-not-in-baseline'; readonly scenario: string }
  | { readonly kind: 'too-few-samples'; readonly scenario: string; readonly samples: number }
  | {
      readonly kind: 'environment-differs';
      readonly scenario: string;
      readonly detail: string;
    };

export interface Comparison {
  readonly deltas: readonly MetricDelta[];
  readonly regressions: readonly MetricDelta[];
  /** Anything that makes the verdict less trustworthy. Never suppressed. */
  readonly problems: readonly ComparisonProblem[];
  readonly verdict: 'pass' | 'fail' | 'inconclusive';
}

function environmentMismatch(
  baseline: MetricsReport,
  current: MetricsReport,
): string | null {
  const a = baseline.environment;
  const b = current.environment;

  if (a.cpuThrottle !== b.cpuThrottle) {
    return `cpuThrottle ${a.cpuThrottle} → ${b.cpuThrottle}`;
  }
  if (a.hardwareConcurrency !== b.hardwareConcurrency) {
    return `hardwareConcurrency ${a.hardwareConcurrency} → ${b.hardwareConcurrency}: different machine`;
  }
  if (a.platform !== b.platform) {
    return `platform ${a.platform} → ${b.platform}: different machine`;
  }
  // The metrics panel's 500ms poll is real work on the same main thread.
  if (a.panelEnabled !== b.panelEnabled) {
    return `panelEnabled ${a.panelEnabled} → ${b.panelEnabled}`;
  }
  return null;
}

function distributionFor(report: MetricsReport, metric: GatedMetric): Distribution {
  switch (metric) {
    case 'apply':
      return report.snapshot.applyDuration;
    case 'domPatch':
      return report.snapshot.domPatchDuration;
    case 'inputTask':
      return report.snapshot.inputTaskDuration;
  }
}

/**
 * Compares a current run against a baseline.
 *
 * Returns `inconclusive` rather than `pass` when the comparison could not
 * actually be made — a missing scenario or a too-small sample must not read as
 * a green build. That distinction is the whole point of having three verdicts
 * instead of two.
 */
export function compareRuns(
  baseline: readonly MetricsReport[],
  current: readonly MetricsReport[],
  thresholds: readonly Threshold[] = DEFAULT_THRESHOLDS,
): Comparison {
  const deltas: MetricDelta[] = [];
  const problems: ComparisonProblem[] = [];

  const currentByName = new Map(current.map((report) => [report.scenario, report]));
  const baselineNames = new Set(baseline.map((report) => report.scenario));

  for (const report of current) {
    if (!baselineNames.has(report.scenario)) {
      // Not a failure: a new scenario has no baseline yet. But it is recorded,
      // so "everything passed" cannot quietly mean "nothing was compared".
      problems.push({ kind: 'scenario-not-in-baseline', scenario: report.scenario });
    }
  }

  for (const baseReport of baseline) {
    const currentReport = currentByName.get(baseReport.scenario);
    if (!currentReport) {
      problems.push({ kind: 'scenario-missing-from-current', scenario: baseReport.scenario });
      continue;
    }

    if (currentReport.snapshot.sampleCount < MIN_SAMPLES_FOR_VERDICT) {
      problems.push({
        kind: 'too-few-samples',
        scenario: baseReport.scenario,
        samples: currentReport.snapshot.sampleCount,
      });
      continue;
    }

    // Anything that changes the numbers for reasons unrelated to the code
    // makes the comparison meaningless. Reported as a problem — which yields
    // `inconclusive` — rather than compared anyway and believed.
    //
    // This is the guard that stops a committed baseline being read as a pass
    // or a fail on somebody else's laptop. Latency baselines are machine
    // properties; CI needs its own, taken in its own container.
    const mismatch = environmentMismatch(baseReport, currentReport);
    if (mismatch) {
      problems.push({
        kind: 'environment-differs',
        scenario: baseReport.scenario,
        detail: mismatch,
      });
      continue;
    }

    for (const threshold of thresholds) {
      const baselineMs = distributionFor(baseReport, threshold.metric)[threshold.statistic];
      const currentMs = distributionFor(currentReport, threshold.metric)[threshold.statistic];
      const deltaMs = currentMs - baselineMs;
      const ratio = baselineMs === 0 ? (currentMs === 0 ? 1 : Infinity) : currentMs / baselineMs;

      deltas.push({
        scenario: baseReport.scenario,
        metric: threshold.metric,
        statistic: threshold.statistic,
        baselineMs,
        currentMs,
        deltaMs,
        ratio,
        // BOTH conditions. Either one alone produces a gate that fires on
        // timer quantization or one that never fires at all.
        isRegression: ratio > threshold.maxRatio && deltaMs > threshold.minAbsoluteMs,
      });
    }
  }

  const regressions = deltas.filter((delta) => delta.isRegression);
  const blocking = problems.filter(
    (problem) => problem.kind !== 'scenario-not-in-baseline',
  );

  const verdict: Comparison['verdict'] =
    regressions.length > 0 ? 'fail' : blocking.length > 0 ? 'inconclusive' : 'pass';

  return { deltas, regressions, problems, verdict };
}

/** Human-readable summary. Sorted worst-first so the interesting line is first. */
export function formatComparison(comparison: Comparison): string {
  const lines: string[] = [];

  for (const problem of comparison.problems) {
    switch (problem.kind) {
      case 'scenario-missing-from-current':
        lines.push(`  ? ${problem.scenario}: in baseline but not in this run`);
        break;
      case 'scenario-not-in-baseline':
        lines.push(`  + ${problem.scenario}: new scenario, no baseline to compare`);
        break;
      case 'too-few-samples':
        lines.push(
          `  ? ${problem.scenario}: only ${problem.samples} samples (need ${MIN_SAMPLES_FOR_VERDICT})`,
        );
        break;
      case 'environment-differs':
        lines.push(`  ? ${problem.scenario}: ${problem.detail}, not comparable`);
        break;
    }
  }

  const ranked = [...comparison.deltas].sort((a, b) => b.ratio - a.ratio);
  for (const delta of ranked.slice(0, 10)) {
    const mark = delta.isRegression ? '✗' : delta.deltaMs < 0 ? '↓' : ' ';
    lines.push(
      `  ${mark} ${delta.scenario} ${delta.metric}.${delta.statistic}: ` +
        `${delta.baselineMs.toFixed(3)} → ${delta.currentMs.toFixed(3)}ms ` +
        `(${delta.deltaMs >= 0 ? '+' : ''}${delta.deltaMs.toFixed(3)}ms)`,
    );
  }

  lines.push('', `verdict: ${comparison.verdict.toUpperCase()}`);
  return lines.join('\n');
}
