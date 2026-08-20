/**
 * Fixed-capacity numeric ring buffer.
 *
 * Implemented (not stubbed) in Milestone 1 because it is the one piece of the
 * measurement stack that must be right before any number is trustworthy: a
 * profiler that allocates on every keystroke perturbs exactly the P99 tail it
 * is trying to measure.
 *
 * Backed by Float64Array, so recording a sample is a single store with zero
 * allocation and no GC pressure.
 */
export class RingBuffer {
  private readonly values: Float64Array;
  private writeIndex = 0;
  private filled = false;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`RingBuffer capacity must be a positive integer, got ${capacity}`);
    }
    this.values = new Float64Array(capacity);
  }

  get capacity(): number {
    return this.values.length;
  }

  get size(): number {
    return this.filled ? this.values.length : this.writeIndex;
  }

  /** Hot path. No allocation, no branching beyond the wrap. */
  push(value: number): void {
    this.values[this.writeIndex] = value;
    this.writeIndex += 1;
    if (this.writeIndex === this.values.length) {
      this.writeIndex = 0;
      this.filled = true;
    }
  }

  clear(): void {
    this.writeIndex = 0;
    this.filled = false;
  }

  /** Copy of the recorded samples, oldest first. Off the hot path. */
  toArray(): number[] {
    const n = this.size;
    const out = new Array<number>(n);
    if (!this.filled) {
      for (let i = 0; i < n; i += 1) out[i] = this.values[i] as number;
      return out;
    }
    for (let i = 0; i < n; i += 1) {
      out[i] = this.values[(this.writeIndex + i) % n] as number;
    }
    return out;
  }
}

/**
 * Nearest-rank percentile on an already-sorted ascending array.
 *
 * Nearest-rank rather than interpolated: an interpolated P99 reports a latency
 * that never occurred. For tail latency we want a value the user actually
 * experienced.
 */
export function percentileSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  if (p <= 0) return sorted[0] as number;
  if (p >= 100) return sorted[sorted.length - 1] as number;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] as number;
}

export interface Distribution {
  readonly count: number;
  readonly min: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
  readonly mean: number;
}

/**
 * Full distribution. Deliberately includes the tail and the max alongside the
 * mean, because a P50 of 2ms with a P99 of 90ms feels worse than a uniform 8ms
 * — the eye notices variance, not averages (docs/PERFORMANCE.md).
 */
export function summarize(samples: readonly number[]): Distribution {
  if (samples.length === 0) {
    return { count: 0, min: NaN, p50: NaN, p95: NaN, p99: NaN, max: NaN, mean: NaN };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  let total = 0;
  for (const value of sorted) total += value;
  return {
    count: sorted.length,
    min: sorted[0] as number,
    p50: percentileSorted(sorted, 50),
    p95: percentileSorted(sorted, 95),
    p99: percentileSorted(sorted, 99),
    max: sorted[sorted.length - 1] as number,
    mean: total / sorted.length,
  };
}
