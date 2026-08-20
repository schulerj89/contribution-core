/**
 * Method A.
 *
 * No timers anywhere: `now` and `scheduleAfterPaint` are both injected, so
 * every case below is deterministic. (See docs/TESTING.md §10 — a previous
 * suite that awaited `setTimeout(0)` was flaky about one run in twelve.)
 */

import { describe, expect, it, vi } from 'vitest';
import { DurationRecorder, InputLatencyProbe } from './latency-probe.js';

/** Controls both the clock and the paint boundary. */
function harness(options: { capacity?: number; maxPendingPerFrame?: number } = {}) {
  let clock = 0;
  const painted: (() => void)[] = [];

  const probe = new InputLatencyProbe({
    now: () => clock,
    scheduleAfterPaint: (callback) => painted.push(callback),
    ...(options.capacity !== undefined ? { capacity: options.capacity } : {}),
    ...(options.maxPendingPerFrame !== undefined
      ? { maxPendingPerFrame: options.maxPendingPerFrame }
      : {}),
  });

  return {
    probe,
    advance: (ms: number) => (clock += ms),
    at: (ms: number) => (clock = ms),
    now: () => clock,
    paintRequests: () => painted.length,
    paint() {
      const pending = painted.splice(0, painted.length);
      pending.forEach((callback) => callback());
    },
  };
}

describe('single input', () => {
  it('samples the interval from input start to after paint', () => {
    const h = harness();
    h.probe.markInput(0);
    h.at(7);
    h.paint();

    const distribution = h.probe.distribution();
    expect(distribution.count).toBe(1);
    expect(distribution.p50).toBe(7);
  });

  it('records nothing until the frame lands', () => {
    const h = harness();
    h.probe.markInput(0);
    expect(h.probe.sampleCount).toBe(0);
    h.paint();
    expect(h.probe.sampleCount).toBe(1);
  });
});

describe('several inputs in one frame', () => {
  it('gives EACH input its own sample against the shared paint time', () => {
    // Three keystrokes, one frame. They all become visible together, so the
    // first waited longest. Recording only the last would understate latency —
    // exactly the wrong direction for a tail metric.
    const h = harness();
    h.probe.markInput(0);
    h.probe.markInput(2);
    h.probe.markInput(5);
    h.at(10);
    h.paint();

    const samples = h.probe.distribution();
    expect(samples.count).toBe(3);
    expect(samples.max).toBe(10); // the earliest input
    expect(samples.min).toBe(5); // the latest
  });

  it('requests only one paint callback per frame', () => {
    const h = harness();
    h.probe.markInput(0);
    h.probe.markInput(1);
    h.probe.markInput(2);
    expect(h.paintRequests()).toBe(1);
  });

  it('re-arms for the next frame after painting', () => {
    const h = harness();
    h.probe.markInput(0);
    h.at(5);
    h.paint();

    h.probe.markInput(5);
    expect(h.paintRequests()).toBe(1);
    h.at(9);
    h.paint();
    expect(h.probe.sampleCount).toBe(2);
    expect(h.probe.distribution().max).toBe(5);
  });
});

describe('overflow', () => {
  it('counts dropped inputs rather than silently discarding them', () => {
    // A nonzero drop count means the reported distribution is incomplete. That
    // has to be visible, or the numbers quietly describe a subset.
    const h = harness({ maxPendingPerFrame: 2 });
    h.probe.markInput(0);
    h.probe.markInput(1);
    h.probe.markInput(2);
    h.probe.markInput(3);

    expect(h.probe.dropped).toBe(2);
    h.at(10);
    h.paint();
    expect(h.probe.distribution().count).toBe(2);
  });

  it('keeps working after an overflow', () => {
    const h = harness({ maxPendingPerFrame: 1 });
    h.probe.markInput(0);
    h.probe.markInput(1);
    h.at(5);
    h.paint();

    h.probe.markInput(5);
    h.at(8);
    h.paint();
    expect(h.probe.distribution().count).toBe(2);
  });
});

describe('reset', () => {
  it('clears samples, drops, and any pending frame', () => {
    const h = harness({ maxPendingPerFrame: 1 });
    h.probe.markInput(0);
    h.probe.markInput(1);
    h.at(5);
    h.paint();
    expect(h.probe.sampleCount).toBe(1);
    expect(h.probe.dropped).toBe(1);

    h.probe.reset();
    expect(h.probe.sampleCount).toBe(0);
    expect(h.probe.dropped).toBe(0);

    // A pending paint from before the reset must not resurrect stale samples.
    h.probe.markInput(10);
    expect(h.paintRequests()).toBe(1);
  });
});

describe('allocation behaviour', () => {
  it('does not grow its buffers while recording', () => {
    // The probe runs inside the task it measures. Allocating per keystroke
    // would perturb precisely the P99 tail it exists to report.
    const h = harness({ capacity: 16 });
    for (let i = 0; i < 500; i += 1) {
      h.probe.markInput(i);
      h.at(i + 1);
      h.paint();
    }
    // Bounded by capacity, not by input count.
    expect(h.probe.sampleCount).toBe(16);
  });

  it('does not call the paint scheduler more than once per frame under load', () => {
    const scheduleAfterPaint = vi.fn();
    const probe = new InputLatencyProbe({ now: () => 0, scheduleAfterPaint });
    for (let i = 0; i < 50; i += 1) probe.markInput(i);
    expect(scheduleAfterPaint).toHaveBeenCalledTimes(1);
  });
});

describe('DurationRecorder', () => {
  it('summarizes recorded durations', () => {
    const recorder = new DurationRecorder(64);
    [1, 2, 3, 4, 100].forEach((value) => recorder.record(value));

    const distribution = recorder.distribution();
    expect(distribution.count).toBe(5);
    expect(distribution.min).toBe(1);
    expect(distribution.max).toBe(100);
  });

  it('reports an empty set as NaN rather than zero', () => {
    // Zero would read as "we measured, and it was instant".
    expect(new DurationRecorder().distribution().p99).toBeNaN();
  });

  it('clears on reset', () => {
    const recorder = new DurationRecorder(8);
    recorder.record(5);
    recorder.reset();
    expect(recorder.sampleCount).toBe(0);
  });
});
