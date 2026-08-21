/**
 * P1 — determinism: same seed produces a byte-identical action sequence.
 * P3 — the regression gate must not fire on timer quantization.
 * P5 — a comparison that could not be made is `inconclusive`, never `pass`.
 *
 * The generation and comparison logic is pure precisely so it can be tested
 * here rather than only observed through a browser run, where a failure would
 * be indistinguishable from noise.
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SCENARIOS,
  FULL_SCENARIOS,
  blocksFor,
  generateActions,
  generateText,
  mulberry32,
} from './scenarios.js';
import type { BenchScenario, WorkloadKind } from './scenarios.js';
import {
  DEFAULT_THRESHOLDS,
  MIN_SAMPLES_FOR_VERDICT,
  compareRuns,
  formatComparison,
} from './compare.js';
import type { MetricsReport } from './collector.js';
import type { Distribution } from './ring-buffer.js';

const WORKLOADS: readonly WorkloadKind[] = [
  'steady-typing',
  'burst-insert',
  'large-paste',
  'formatting-burst',
  'undo-redo-burst',
  'delete-heavy',
];

const scenarioOf = (overrides: Partial<BenchScenario> = {}): BenchScenario => ({
  name: 'test',
  workload: 'steady-typing',
  documentChars: 1000,
  samples: 50,
  cpuThrottle: 1,
  seed: 1234,
  intervalMs: 8,
  ...overrides,
});

describe('P1 — determinism', () => {
  it.each(WORKLOADS)('%s produces an identical sequence from the same seed', (workload) => {
    const scenario = scenarioOf({ workload });
    expect(generateActions(scenario)).toEqual(generateActions(scenario));
  });

  it.each(WORKLOADS)('%s produces a DIFFERENT sequence from a different seed', (workload) => {
    // Guards the vacuous version: a generator that ignored its seed would pass
    // the test above perfectly.
    const a = generateActions(scenarioOf({ workload, seed: 1 }));
    const b = generateActions(scenarioOf({ workload, seed: 2 }));
    expect(a).not.toEqual(b);
  });

  it('the PRNG is stable across runs — these values are the contract', () => {
    // Pinned literals, not a self-comparison. If mulberry32 is ever "improved",
    // every committed baseline silently becomes incomparable, and this is what
    // catches that.
    const random = mulberry32(0x5eed);
    const first = [random(), random(), random()].map((value) => Number(value.toFixed(10)));
    expect(first).toEqual([0.710032037, 0.2863366485, 0.9519026265]);
  });

  it('generated filler text is deterministic and exactly the requested length', () => {
    expect(generateText(1000, 7)).toBe(generateText(1000, 7));
    expect(generateText(1000, 7)).toHaveLength(1000);
    expect(generateText(0, 7)).toHaveLength(0);
  });

  it('every scenario name in a matrix is unique', () => {
    // Two scenarios sharing a name would silently overwrite each other in the
    // report, and the baseline comparison keys on name.
    for (const matrix of [DEFAULT_SCENARIOS, FULL_SCENARIOS]) {
      const names = matrix.map((scenario) => scenario.name);
      expect(new Set(names).size, `duplicate scenario name in a matrix`).toBe(names.length);
    }
  });

  it('the full matrix is sizes x workloads x throttle', () => {
    expect(FULL_SCENARIOS).toHaveLength(4 * 6 * 2);
  });

  it('the default run exercises throttling, not only the unthrottled path', () => {
    // Otherwise the CDP throttling code is only ever run under --full, which is
    // to say almost never, which is to say it is broken and nobody knows.
    expect(DEFAULT_SCENARIOS.some((scenario) => scenario.cpuThrottle > 1)).toBe(true);
  });
});

describe('workload shapes', () => {
  it('steady typing emits exactly one action per sample', () => {
    expect(generateActions(scenarioOf({ samples: 25 }))).toHaveLength(25);
  });

  it('formatting bursts actually format — a selection then a toggle', () => {
    const actions = generateActions(scenarioOf({ workload: 'formatting-burst', samples: 3 }));
    expect(actions.some((a) => a.kind === 'press' && a.key === 'Shift+ArrowLeft')).toBe(true);
    expect(actions.filter((a) => a.kind === 'press' && a.key === 'Control+b')).toHaveLength(3);
  });

  it('undo/redo bursts type first, so there is something to undo', () => {
    const actions = generateActions(scenarioOf({ workload: 'undo-redo-burst', samples: 8 }));
    expect(actions.slice(0, 4).every((a) => a.kind === 'type')).toBe(true);
    expect(actions.slice(4).every((a) => a.kind === 'press')).toBe(true);
  });

  it('every workload emits exactly `samples` measured inputs', () => {
    // `samples` has to mean the same thing in every workload, or two reports
    // are not comparable. Arrow-key presses are excluded because they produce
    // no beforeinput and so are never measured.
    const measurable = (a: { kind: string; key?: string }) =>
      a.kind !== 'press' || (a.key !== 'Shift+ArrowLeft' && a.key !== 'ArrowRight');

    for (const workload of WORKLOADS) {
      const actions = generateActions(scenarioOf({ workload, samples: 40 }));
      expect(actions.filter(measurable), `${workload} sample count`).toHaveLength(40);
    }
  });

  it('every default scenario can reach a verdict', () => {
    // A scenario with fewer samples than the comparison minimum is permanently
    // inconclusive, which is a gate that silently never fires.
    for (const scenario of DEFAULT_SCENARIOS) {
      expect(scenario.samples, `${scenario.name} can never be compared`).toBeGreaterThanOrEqual(
        MIN_SAMPLES_FOR_VERDICT,
      );
    }
  });

  it('delete-heavy mixes deletes with typing rather than only deleting', () => {
    // Only deleting would empty the document and then measure no-ops.
    const actions = generateActions(scenarioOf({ workload: 'delete-heavy', samples: 200 }));
    const deletes = actions.filter((a) => a.kind === 'press' && a.key === 'Backspace').length;
    expect(deletes).toBeGreaterThan(20);
    expect(deletes).toBeLessThan(180);
  });

  it('burst-insert emits one input event per sample, not one per character', () => {
    // `samples` must mean the same thing in every workload or the reports are
    // not comparable to each other.
    const actions = generateActions(scenarioOf({ workload: 'burst-insert', samples: 30 }));
    expect(actions).toHaveLength(30);
    expect(actions.every((a) => a.kind === 'paste')).toBe(true);
  });

  it('large paste inserts genuinely large text, once per sample', () => {
    const actions = generateActions(scenarioOf({ workload: 'large-paste', samples: 40 }));
    expect(actions).toHaveLength(40);
    expect(actions.every((a) => a.kind === 'paste' && a.text.length === 2000)).toBe(true);
  });

  it('block count follows document size at the documented ratio', () => {
    expect(blocksFor(50_000)).toBe(125);
    expect(blocksFor(1)).toBe(1);
    expect(blocksFor(0)).toBe(1);
  });
});

// ---------------------------------------------------------------------------

const dist = (p50: number, p99: number): Distribution => ({
  count: 200,
  min: p50,
  p50,
  p95: p99,
  p99,
  max: p99,
  mean: p50,
});

function reportOf(
  scenario: string,
  values: { apply?: [number, number]; patch?: [number, number]; task?: [number, number] },
  overrides: {
    sampleCount?: number;
    cpuThrottle?: number;
    hardwareConcurrency?: number;
    platform?: string;
    panelEnabled?: boolean;
  } = {},
): MetricsReport {
  const [applyP50, applyP99] = values.apply ?? [0.1, 0.2];
  const [patchP50, patchP99] = values.patch ?? [0.1, 0.2];
  const [taskP50, taskP99] = values.task ?? [0.5, 1.0];
  return {
    schemaVersion: 1,
    scenario,
    environment: {
      userAgent: 'test',
      platform: overrides.platform ?? 'test',
      hardwareConcurrency: overrides.hardwareConcurrency ?? 8,
      deviceMemoryGb: null,
      cpuThrottle: overrides.cpuThrottle ?? 1,
      panelEnabled: overrides.panelEnabled ?? true,
      timestamp: '2026-01-01T00:00:00.000Z',
      commit: 'abc123',
    },
    snapshot: {
      inputToPaint: {
        'A-raf-postmessage': { available: false, reason: 'not needed in this test' },
        'B-event-timing': { available: false, reason: 'not needed in this test' },
      },
      applyDuration: dist(applyP50, applyP99),
      domPatchDuration: dist(patchP50, patchP99),
      inputTaskDuration: dist(taskP50, taskP99),
      longTasks: { available: false, reason: 'test' },
      jsHeapBytes: { available: false, reason: 'test' },
      framePacing: { frames: 0, dropped: 0, expectedIntervalMs: 16.67 },
      document: { chars: 1000, blocks: 3 },
      sampleCount: overrides.sampleCount ?? 200,
      droppedSamples: 0,
      probeOverheadMs: dist(0.01, 0.02),
    },
    methodNotes: { 'A-raf-postmessage': '', 'B-event-timing': '' },
  } as MetricsReport;
}

describe('P3 — the gate does not fire on noise', () => {
  it('a one-tick timer quantization step is not a regression', () => {
    // 0.1ms -> 0.2ms is +100% and utterly meaningless: Chromium clamps
    // performance.now() to 0.1ms. This is THE case the absolute floor exists
    // for, and a ratio-only gate would fail the build here.
    const baseline = [reportOf('s', { apply: [0.1, 0.1] })];
    const current = [reportOf('s', { apply: [0.2, 0.2] })];

    const result = compareRuns(baseline, current);
    expect(result.verdict, 'the gate fired on timer quantization').toBe('pass');
  });

  it('a genuine slowdown IS a regression', () => {
    // Same ratio as the quantization case above (2x), but far above the
    // absolute floor — which is what separates the two.
    const baseline = [reportOf('s', { task: [0.5, 1.0] })];
    const current = [reportOf('s', { task: [8.0, 16.0] })];

    const result = compareRuns(baseline, current);
    expect(result.verdict).toBe('fail');
    expect(result.regressions.map((r) => `${r.metric}.${r.statistic}`)).toContain('inputTask.p50');
  });

  it('a small slowdown in apply is caught even though inputTask would miss it', () => {
    // `inputTask`'s floor has to be high because large-paste is noisy, so it
    // alone would let a 1ms regression through. The tight floors on `apply`
    // and `domPatch` are where the gate's real resolution comes from.
    const baseline = [reportOf('s', { apply: [0.1, 0.2], task: [0.5, 1.0] })];
    const current = [reportOf('s', { apply: [1.6, 2.0], task: [2.0, 2.5] })];

    const result = compareRuns(baseline, current);
    expect(result.verdict).toBe('fail');
    expect(result.regressions.map((r) => `${r.metric}.${r.statistic}`)).toContain('apply.p50');
  });

  it('a large absolute change within the ratio is not a regression', () => {
    // The other half of "BOTH conditions": +0.6ms is over the floor, but it is
    // only a 20% change, which is within run-to-run variance.
    const baseline = [reportOf('s', { task: [3.0, 3.0] })];
    const current = [reportOf('s', { task: [3.6, 3.6] })];
    expect(compareRuns(baseline, current).verdict).toBe('pass');
  });

  it('an improvement is never a regression', () => {
    const baseline = [reportOf('s', { task: [4.0, 8.0] })];
    const current = [reportOf('s', { task: [0.5, 1.0] })];
    const result = compareRuns(baseline, current);
    expect(result.verdict).toBe('pass');
    expect(result.deltas.every((d) => !d.isRegression)).toBe(true);
  });

  it('input→paint cannot fail a build, however bad it looks', () => {
    // Deliberate: method A is dominated by vsync wait and method B is rounded
    // to 8ms. Gating on either measures the display, not the code.
    expect(DEFAULT_THRESHOLDS.map((t) => t.metric)).not.toContain('inputToPaint');
    expect(new Set(DEFAULT_THRESHOLDS.map((t) => t.metric))).toEqual(
      new Set(['apply', 'domPatch', 'inputTask']),
    );
  });
});

describe('P5 — an unmade comparison is not a pass', () => {
  it('a scenario missing from the current run is inconclusive', () => {
    const result = compareRuns([reportOf('a', {}), reportOf('b', {})], [reportOf('a', {})]);
    expect(result.verdict).toBe('inconclusive');
    expect(result.problems[0]).toMatchObject({ kind: 'scenario-missing-from-current' });
  });

  it('too few samples is inconclusive, not a pass on a lucky number', () => {
    const result = compareRuns(
      [reportOf('a', {})],
      [reportOf('a', { task: [0.1, 0.1] }, { sampleCount: MIN_SAMPLES_FOR_VERDICT - 1 })],
    );
    expect(result.verdict).toBe('inconclusive');
    expect(result.problems[0]).toMatchObject({ kind: 'too-few-samples' });
  });

  it('a throttle mismatch is inconclusive rather than a false regression', () => {
    // A 4x-throttled run against an unthrottled baseline is slower by design.
    const result = compareRuns(
      [reportOf('a', { task: [0.5, 1.0] }, { cpuThrottle: 1 })],
      [reportOf('a', { task: [4.0, 8.0] }, { cpuThrottle: 4 })],
    );
    expect(result.verdict).toBe('inconclusive');
    expect(result.regressions).toHaveLength(0);
  });

  it('a different machine is inconclusive, not a verdict', () => {
    // The guard that stops a committed baseline being believed on somebody
    // else's laptop. Latency baselines are machine properties.
    const result = compareRuns(
      [reportOf('a', { task: [0.5, 1.0] }, { hardwareConcurrency: 24 })],
      [reportOf('a', { task: [4.0, 8.0] }, { hardwareConcurrency: 4 })],
    );
    expect(result.verdict).toBe('inconclusive');
    expect(result.regressions).toHaveLength(0);
  });

  it('a run with the metrics panel off is not comparable to one with it on', () => {
    const result = compareRuns(
      [reportOf('a', { task: [0.5, 1.0] }, { panelEnabled: true })],
      [reportOf('a', { task: [4.0, 8.0] }, { panelEnabled: false })],
    );
    expect(result.verdict).toBe('inconclusive');
  });

  it('a brand-new scenario is reported but does not block', () => {
    const result = compareRuns([reportOf('a', {})], [reportOf('a', {}), reportOf('new', {})]);
    expect(result.verdict).toBe('pass');
    expect(result.problems).toContainEqual({
      kind: 'scenario-not-in-baseline',
      scenario: 'new',
    });
  });

  it('an empty baseline compares nothing and says so', () => {
    const result = compareRuns([], [reportOf('a', {})]);
    expect(result.deltas).toHaveLength(0);
    expect(result.problems).toHaveLength(1);
  });

  it('a zero baseline reports an infinite ratio rather than NaN', () => {
    const result = compareRuns([reportOf('a', { apply: [0, 0] })], [reportOf('a', { apply: [1, 1] })]);
    const delta = result.deltas.find((d) => d.metric === 'apply' && d.statistic === 'p50')!;
    expect(delta.ratio).toBe(Infinity);
    expect(Number.isNaN(delta.ratio)).toBe(false);
  });

  it('zero against zero is unchanged, not infinite', () => {
    const result = compareRuns([reportOf('a', { apply: [0, 0] })], [reportOf('a', { apply: [0, 0] })]);
    const delta = result.deltas.find((d) => d.metric === 'apply' && d.statistic === 'p50')!;
    expect(delta.ratio).toBe(1);
    expect(delta.isRegression).toBe(false);
  });
});

describe('reporting', () => {
  it('names the regressed metric in the summary', () => {
    const result = compareRuns(
      [reportOf('steady-typing-10k', { task: [0.5, 1.0] })],
      [reportOf('steady-typing-10k', { task: [4.0, 8.0] })],
    );
    const text = formatComparison(result);
    expect(text).toContain('steady-typing-10k');
    expect(text).toContain('inputTask.p50');
    expect(text).toContain('FAIL');
  });

  it('surfaces problems in the summary rather than hiding them', () => {
    const result = compareRuns([reportOf('a', {}), reportOf('gone', {})], [reportOf('a', {})]);
    expect(formatComparison(result)).toContain('gone');
  });
});
