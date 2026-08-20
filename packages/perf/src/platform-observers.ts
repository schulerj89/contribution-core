/**
 * Method B and the platform observers.
 *
 * Every one of these depends on a browser API that may be absent. The rule
 * throughout: an unavailable metric is reported as UNAVAILABLE, never as zero.
 * A zero says "we measured, and it was fine"; that would be a fabricated
 * measurement, and docs/PERFORMANCE.md rule 5 forbids it.
 */

import { RingBuffer, summarize } from './ring-buffer.js';
import type { Distribution } from './ring-buffer.js';

export interface Observation<T> {
  readonly available: boolean;
  readonly value: T | null;
  /** Why it is unavailable, for the HUD to show instead of a number. */
  readonly reason?: string;
}

const unavailable = <T>(reason: string): Observation<T> => ({
  available: false,
  value: null,
  reason,
});

const observed = <T>(value: T): Observation<T> => ({ available: true, value });

// ---------------------------------------------------------------------------
// Method B — Event Timing API
// ---------------------------------------------------------------------------

/** Input event types worth attributing typing latency to. */
const TYPING_EVENTS = new Set(['keydown', 'beforeinput', 'input', 'keypress']);

/**
 * Method B — browser-reported input latency, INCLUDING presentation.
 *
 * This is the honest quantity: hardware timestamp → the frame the user saw.
 * Its limitation is fatal for our target though — `duration` is rounded to the
 * nearest **8ms**, so it cannot resolve a 4ms P50 at all. It is here to catch
 * Method A lying by a large margin, not to grade it.
 *
 * The two bracket reality. They are never averaged together.
 */
export class EventTimingProbe {
  private readonly samples = new RingBuffer(2048);
  private observer: PerformanceObserver | null = null;
  private unavailableReason: string | null = null;

  constructor(view: typeof globalThis = globalThis) {
    const Observer = (view as { PerformanceObserver?: typeof PerformanceObserver })
      .PerformanceObserver;

    if (typeof Observer !== 'function') {
      this.unavailableReason = 'PerformanceObserver is not implemented here';
      return;
    }
    // Firefox and Safari have shipped this at different times; feature-detect
    // rather than assume.
    const supported = (Observer as unknown as { supportedEntryTypes?: readonly string[] })
      .supportedEntryTypes;
    if (supported && !supported.includes('event')) {
      this.unavailableReason = 'this browser does not support event timing';
      return;
    }

    try {
      this.observer = new Observer((list) => {
        for (const entry of list.getEntries()) {
          if (TYPING_EVENTS.has(entry.name)) this.samples.push(entry.duration);
        }
      });
      // durationThreshold 0 asks for everything the browser will give; it still
      // clamps to its own 8ms floor.
      this.observer.observe({ type: 'event', durationThreshold: 0 } as PerformanceObserverInit);
    } catch (error) {
      this.observer = null;
      this.unavailableReason = `event timing failed to start: ${String(error)}`;
    }
  }

  distribution(): Observation<Distribution> {
    if (this.unavailableReason) return unavailable(this.unavailableReason);
    if (this.samples.size === 0) {
      return unavailable('no event-timing entries yet (duration is rounded to 8ms)');
    }
    return observed(summarize(this.samples.toArray()));
  }

  get sampleCount(): number {
    return this.samples.size;
  }

  reset(): void {
    this.samples.clear();
  }

  dispose(): void {
    this.observer?.disconnect();
    this.observer = null;
  }
}

// ---------------------------------------------------------------------------
// Long tasks
// ---------------------------------------------------------------------------

export interface LongTaskSummary {
  readonly count: number;
  readonly worstMs: number;
  readonly totalMs: number;
}

/**
 * Tasks over 50ms — the ones that visibly block input regardless of what the
 * per-keystroke numbers say. A P50 of 2ms alongside a 300ms long task is a
 * janky editor.
 */
export class LongTaskProbe {
  private count = 0;
  private worstMs = 0;
  private totalMs = 0;
  private observer: PerformanceObserver | null = null;
  private unavailableReason: string | null = null;

  constructor(view: typeof globalThis = globalThis) {
    const Observer = (view as { PerformanceObserver?: typeof PerformanceObserver })
      .PerformanceObserver;

    if (typeof Observer !== 'function') {
      this.unavailableReason = 'PerformanceObserver is not implemented here';
      return;
    }
    const supported = (Observer as unknown as { supportedEntryTypes?: readonly string[] })
      .supportedEntryTypes;
    if (supported && !supported.includes('longtask')) {
      // Notably absent in Safari and Firefox.
      this.unavailableReason = 'this browser does not report long tasks';
      return;
    }

    try {
      this.observer = new Observer((list) => {
        for (const entry of list.getEntries()) {
          this.count += 1;
          this.totalMs += entry.duration;
          if (entry.duration > this.worstMs) this.worstMs = entry.duration;
        }
      });
      this.observer.observe({ type: 'longtask', buffered: true } as PerformanceObserverInit);
    } catch (error) {
      this.observer = null;
      this.unavailableReason = `long task observation failed to start: ${String(error)}`;
    }
  }

  summary(): Observation<LongTaskSummary> {
    if (this.unavailableReason) return unavailable(this.unavailableReason);
    return observed({ count: this.count, worstMs: this.worstMs, totalMs: this.totalMs });
  }

  reset(): void {
    this.count = 0;
    this.worstMs = 0;
    this.totalMs = 0;
  }

  dispose(): void {
    this.observer?.disconnect();
    this.observer = null;
  }
}

// ---------------------------------------------------------------------------
// Heap
// ---------------------------------------------------------------------------

interface ChromiumMemory {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
}

/**
 * `performance.memory` is Chromium-only and non-standard. Elsewhere this
 * reports unavailable rather than 0 — interpolating a heap size would be
 * inventing data.
 */
export function readHeapBytes(view: typeof globalThis = globalThis): Observation<number> {
  const memory = (view as { performance?: { memory?: ChromiumMemory } }).performance?.memory;
  if (!memory || typeof memory.usedJSHeapSize !== 'number') {
    return unavailable('performance.memory is Chromium-only');
  }
  return observed(memory.usedJSHeapSize);
}

// ---------------------------------------------------------------------------
// Frame pacing
// ---------------------------------------------------------------------------

/**
 * Counts frames that took materially longer than the display's budget.
 *
 * Uses the observed frame interval rather than assuming 60Hz: a 120Hz display
 * has an 8.3ms budget, and hardcoding 16.7ms would report a perfect run as
 * perfect on hardware where it was not.
 */
export class FramePacingProbe {
  private lastFrameAt: number | null = null;
  private intervals = new RingBuffer(240);
  private dropped = 0;
  private frames = 0;

  /** Call once per animation frame. */
  markFrame(timestamp: number): void {
    if (this.lastFrameAt !== null) {
      const delta = timestamp - this.lastFrameAt;
      this.intervals.push(delta);
      this.frames += 1;
      if (delta > this.expectedIntervalMs() * 1.5) this.dropped += 1;
    }
    this.lastFrameAt = timestamp;
  }

  /** Median observed interval — robust to the startup and stall outliers a
   *  mean would absorb. */
  expectedIntervalMs(): number {
    if (this.intervals.size < 10) return 1000 / 60;
    return summarize(this.intervals.toArray()).p50;
  }

  summary(): { frames: number; dropped: number; expectedIntervalMs: number } {
    return {
      frames: this.frames,
      dropped: this.dropped,
      expectedIntervalMs: this.expectedIntervalMs(),
    };
  }

  reset(): void {
    this.lastFrameAt = null;
    this.intervals.clear();
    this.dropped = 0;
    this.frames = 0;
  }
}
