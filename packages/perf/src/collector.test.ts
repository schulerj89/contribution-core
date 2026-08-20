/**
 * The reporting contract.
 *
 * docs/PERFORMANCE.md commits to five rules. Two of them are enforceable in
 * code and are what most of this file checks:
 *
 *   - never report a number that was not produced by a run
 *   - absent metrics are reported as absent, never interpolated
 *
 * A zero would read as "we measured, and it was fine". That is a fabricated
 * measurement, and it is the single easiest way for this prototype to become
 * dishonest.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  MetricsCollector,
  METHOD_NOTES,
  buildReport,
  captureEnvironment,
  serializeReport,
} from './collector.js';
import {
  EventTimingProbe,
  FramePacingProbe,
  LongTaskProbe,
  readHeapBytes,
} from './platform-observers.js';

function collector(view?: typeof globalThis) {
  let clock = 0;
  const painted: (() => void)[] = [];
  const instance = new MetricsCollector({
    now: () => clock,
    scheduleAfterPaint: (callback) => painted.push(callback),
    ...(view ? { view } : {}),
  });
  return {
    instance,
    at: (ms: number) => (clock = ms),
    paint: () => painted.splice(0, painted.length).forEach((callback) => callback()),
  };
}

describe('unavailable metrics are reported as unavailable', () => {
  it('reports method A as unavailable before anything is sampled', () => {
    const c = collector();
    const observation = c.instance.snapshot().inputToPaint['A-raf-postmessage'];
    expect(observation.available).toBe(false);
    expect(observation.value).toBeNull();
    expect(observation.reason).toBeTruthy();
  });

  it('reports method B as unavailable where PerformanceObserver does not exist', () => {
    // Node and jsdom. The probe must degrade, not throw.
    const observation = new EventTimingProbe({} as typeof globalThis).distribution();
    expect(observation.available).toBe(false);
    expect(observation.value).toBeNull();
    expect(observation.reason).toContain('PerformanceObserver');
  });

  it('reports method B as unavailable where the browser lacks event timing', () => {
    const view = {
      PerformanceObserver: Object.assign(function () {}, { supportedEntryTypes: ['longtask'] }),
    } as unknown as typeof globalThis;
    const observation = new EventTimingProbe(view).distribution();
    expect(observation.available).toBe(false);
    expect(observation.reason).toContain('does not support event timing');
  });

  it('reports long tasks as unavailable where the browser does not report them', () => {
    // Safari and Firefox. Reporting `count: 0` here would claim a clean run.
    const view = {
      PerformanceObserver: Object.assign(function () {}, { supportedEntryTypes: ['event'] }),
    } as unknown as typeof globalThis;
    const observation = new LongTaskProbe(view).summary();
    expect(observation.available).toBe(false);
    expect(observation.value).toBeNull();
    expect(observation.reason).toContain('does not report long tasks');
  });

  it('reports heap as unavailable off Chromium rather than as 0', () => {
    expect(readHeapBytes({ performance: {} } as typeof globalThis)).toMatchObject({
      available: false,
      value: null,
    });
    expect(
      readHeapBytes({ performance: { memory: { usedJSHeapSize: 42, totalJSHeapSize: 99 } } } as unknown as typeof globalThis),
    ).toMatchObject({ available: true, value: 42 });
  });

  it('survives an observer that throws on construction', () => {
    const view = {
      PerformanceObserver: class {
        constructor() {
          throw new Error('nope');
        }
      },
    } as unknown as typeof globalThis;
    expect(() => new EventTimingProbe(view)).not.toThrow();
    expect(new EventTimingProbe(view).distribution().available).toBe(false);
  });
});

describe('snapshot', () => {
  it('carries the document shape, so a number is never bare', () => {
    const c = collector();
    c.instance.setDocumentShape({ chars: 10_000, blocks: 250 });
    expect(c.instance.snapshot().document).toEqual({ chars: 10_000, blocks: 250 });
  });

  it('records apply and patch durations separately', () => {
    // Separating them is what tells you whether a regression is in the model
    // or in the DOM.
    const c = collector();
    c.instance.recordApply(0.4);
    c.instance.recordApply(0.6);
    c.instance.recordPatch(1.5);

    const snapshot = c.instance.snapshot();
    expect(snapshot.applyDuration.count).toBe(2);
    expect(snapshot.domPatchDuration.count).toBe(1);
    expect(snapshot.domPatchDuration.p50).toBe(1.5);
  });

  it('reports probe overhead, because the observer effect is real', () => {
    const c = collector();
    c.instance.recordProbeOverhead(0.01);
    expect(c.instance.snapshot().probeOverheadMs.count).toBe(1);
  });

  it('surfaces dropped samples', () => {
    const c = collector();
    expect(c.instance.snapshot().droppedSamples).toBe(0);
  });

  it('becomes available once input is sampled', () => {
    const c = collector();
    c.instance.markInput(0);
    c.at(6);
    c.paint();

    const observation = c.instance.snapshot().inputToPaint['A-raf-postmessage'];
    expect(observation.available).toBe(true);
    expect(observation.value?.p50).toBe(6);
  });
});

describe('frame pacing', () => {
  it('derives the frame budget from observed intervals, not a hardcoded 60Hz', () => {
    // On a 120Hz display the budget is 8.3ms. Assuming 16.7 would report a
    // janky run as smooth.
    const pacing = new FramePacingProbe();
    for (let i = 0; i <= 30; i += 1) pacing.markFrame(i * 8.3);
    expect(pacing.expectedIntervalMs()).toBeCloseTo(8.3, 1);
    expect(pacing.summary().dropped).toBe(0);
  });

  it('counts a stalled frame as dropped', () => {
    const pacing = new FramePacingProbe();
    for (let i = 0; i <= 30; i += 1) pacing.markFrame(i * 16.7);
    pacing.markFrame(30 * 16.7 + 100);
    expect(pacing.summary().dropped).toBe(1);
  });

  it('needs no frames to produce a summary', () => {
    expect(new FramePacingProbe().summary().frames).toBe(0);
  });
});

describe('report', () => {
  const environment = captureEnvironment(
    { timestamp: '2026-08-20T00:00:00.000Z', commit: 'abc123', cpuThrottle: 4 },
    {
      navigator: { userAgent: 'TestAgent/1.0', platform: 'TestOS', hardwareConcurrency: 8 },
    } as unknown as typeof globalThis,
  );

  it('captures the environment without inventing missing fields', () => {
    expect(environment.userAgent).toBe('TestAgent/1.0');
    expect(environment.hardwareConcurrency).toBe(8);
    expect(environment.deviceMemoryGb).toBeNull();
    expect(environment.cpuThrottle).toBe(4);
  });

  it('falls back to "unknown" rather than a plausible-looking default', () => {
    const bare = captureEnvironment({ timestamp: 'now' }, {} as typeof globalThis);
    expect(bare.userAgent).toBe('unknown');
    expect(bare.hardwareConcurrency).toBeNull();
    expect(bare.cpuThrottle).toBe(1);
  });

  it('takes the timestamp as a parameter so a report is reproducible', () => {
    expect(environment.timestamp).toBe('2026-08-20T00:00:00.000Z');
  });

  it('ships the method caveats alongside the numbers', () => {
    // A reader must not be able to see a latency figure without also seeing
    // what it does and does not mean.
    const c = collector();
    const report = buildReport('steady-typing-1k', c.instance.snapshot(), environment);

    // Method A is biased in BOTH directions and the note must say so. It read
    // "biased HIGH" until Milestone 4 measured it against method B and found
    // it reports roughly half — the pre-handler browser time it omits outweighs
    // the vsync wait it includes.
    expect(report.methodNotes['A-raf-postmessage']).toContain('biased LOW');
    expect(report.methodNotes['A-raf-postmessage']).toContain('biased HIGH');
    expect(report.methodNotes['A-raf-postmessage']).toContain('NEITHER');
    expect(report.methodNotes['B-event-timing']).toContain('rounded to 8ms');
    expect(report.scenario).toBe('steady-typing-1k');
  });

  it('serializes to stable, diffable JSON', () => {
    const c = collector();
    c.instance.setDocumentShape({ chars: 5, blocks: 1 });
    const report = buildReport('scenario', c.instance.snapshot(), environment);

    const json = serializeReport(report);
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect(parsed['schemaVersion']).toBe(1);
    expect(serializeReport(report)).toBe(json);
    // Unavailable metrics survive the round trip as null, not as 0.
    expect(
      (parsed['snapshot'] as { inputToPaint: Record<string, { value: unknown }> }).inputToPaint[
        'A-raf-postmessage'
      ]!.value,
    ).toBeNull();
  });

  it('documents every method it can report', () => {
    expect(Object.keys(METHOD_NOTES).sort()).toEqual(['A-raf-postmessage', 'B-event-timing']);
  });
});

describe('lifecycle', () => {
  it('disposes observers without throwing where none exist', () => {
    const c = collector();
    expect(() => c.instance.dispose()).not.toThrow();
  });

  it('resets every probe', () => {
    const c = collector();
    c.instance.markInput(0);
    c.at(5);
    c.paint();
    c.instance.recordApply(1);
    c.instance.reset();

    const snapshot = c.instance.snapshot();
    expect(snapshot.sampleCount).toBe(0);
    expect(snapshot.applyDuration.count).toBe(0);
  });

  it('disconnects a real observer on dispose', () => {
    const disconnect = vi.fn();
    const view = {
      PerformanceObserver: class {
        observe() {}
        disconnect = disconnect;
      },
    } as unknown as typeof globalThis;

    const probe = new EventTimingProbe(view);
    probe.dispose();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
