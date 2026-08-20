import { describe, expect, it } from 'vitest';
import { RingBuffer, percentileSorted, summarize } from './ring-buffer.js';

describe('RingBuffer', () => {
  it('reports size before wrapping', () => {
    const buffer = new RingBuffer(4);
    buffer.push(1);
    buffer.push(2);
    expect(buffer.size).toBe(2);
    expect(buffer.toArray()).toEqual([1, 2]);
  });

  it('retains the most recent samples after wrapping, oldest first', () => {
    const buffer = new RingBuffer(3);
    for (const value of [1, 2, 3, 4, 5]) buffer.push(value);
    expect(buffer.size).toBe(3);
    expect(buffer.toArray()).toEqual([3, 4, 5]);
  });

  it('handles an exact wrap boundary', () => {
    const buffer = new RingBuffer(3);
    for (const value of [1, 2, 3]) buffer.push(value);
    expect(buffer.toArray()).toEqual([1, 2, 3]);
    buffer.push(4);
    expect(buffer.toArray()).toEqual([2, 3, 4]);
  });

  it('clears back to empty', () => {
    const buffer = new RingBuffer(2);
    buffer.push(1);
    buffer.push(2);
    buffer.push(3);
    buffer.clear();
    expect(buffer.size).toBe(0);
    expect(buffer.toArray()).toEqual([]);
  });

  it('rejects invalid capacity', () => {
    expect(() => new RingBuffer(0)).toThrow(RangeError);
    expect(() => new RingBuffer(-1)).toThrow(RangeError);
    expect(() => new RingBuffer(1.5)).toThrow(RangeError);
  });
});

describe('percentileSorted', () => {
  const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

  it('uses nearest-rank so it never reports a value that did not occur', () => {
    expect(sorted).toContain(percentileSorted(sorted, 50));
    expect(sorted).toContain(percentileSorted(sorted, 99));
    expect(percentileSorted(sorted, 50)).toBe(5);
    expect(percentileSorted(sorted, 100)).toBe(10);
  });

  it('clamps out-of-range percentiles to the extremes', () => {
    expect(percentileSorted(sorted, 0)).toBe(1);
    expect(percentileSorted(sorted, 150)).toBe(10);
  });

  it('returns NaN for an empty sample set rather than a misleading zero', () => {
    expect(percentileSorted([], 50)).toBeNaN();
  });
});

describe('summarize', () => {
  it('reports the tail alongside the mean', () => {
    const distribution = summarize([1, 1, 1, 1, 100]);
    expect(distribution.count).toBe(5);
    expect(distribution.min).toBe(1);
    expect(distribution.p50).toBe(1);
    expect(distribution.max).toBe(100);
    expect(distribution.mean).toBeCloseTo(20.8);
  });

  it('does not mutate the caller\'s samples', () => {
    const samples = [3, 1, 2];
    summarize(samples);
    expect(samples).toEqual([3, 1, 2]);
  });

  it('returns NaN fields for no samples', () => {
    expect(summarize([]).count).toBe(0);
    expect(summarize([]).p99).toBeNaN();
  });
});
