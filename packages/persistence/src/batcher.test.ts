/**
 * P3 — worst-case unsaved work is bounded, and statable.
 *
 * The batcher is where "how much can the user lose" is decided. Both bounds
 * get an explicit test, because the failure mode is invisible in normal use:
 * everything looks fine right up until a crash, and then the amount lost is
 * whatever the policy actually was rather than whatever the docs claimed.
 */

import { describe, expect, it } from 'vitest';
import { PERSIST_FLUSH_INTERVAL_MS, PERSIST_FLUSH_MAX_OPS, asClientId, asOpId } from '@contribution/core';
import type { LoggedOperation } from '@contribution/core';
import { WriteBatcher } from './batcher.js';
import type { FlushReason } from './batcher.js';

function harness(options: { maxOps?: number; intervalMs?: number } = {}) {
  let clock = 0;
  const painted: (() => void)[] = [];
  const flushes: { batch: readonly LoggedOperation[]; reason: FlushReason }[] = [];

  const batcher = new WriteBatcher<LoggedOperation>({
    now: () => clock,
    scheduleAfterPaint: (callback) => painted.push(callback),
    flush: (batch, reason) => flushes.push({ batch, reason }),
    ...(options.maxOps !== undefined ? { maxOps: options.maxOps } : {}),
    ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
  });

  return {
    batcher,
    flushes,
    at: (ms: number) => (clock = ms),
    advance: (ms: number) => (clock += ms),
    paintCount: () => painted.length,
    paint() {
      painted.splice(0, painted.length).forEach((callback) => callback());
    },
    written: () => flushes.flatMap((f) => f.batch).length,
  };
}

let counter = 0;
const op = (): LoggedOperation => ({
  opId: asOpId(`op-${(counter += 1)}`),
  clientId: asClientId('c'),
  seq: counter,
  baseVersion: counter - 1,
  op: { type: 'RemoveBlock', blockId: 'b' as never },
  createdAt: 0,
});

describe('P3 — bounded loss', () => {
  it('flushes at the operation ceiling without waiting for a quiet frame', () => {
    // Under sustained typing the post-paint scheduler may never give us an
    // idle moment. The count ceiling is what stops starvation from becoming
    // unbounded data loss.
    const h = harness({ maxOps: 4 });
    for (let i = 0; i < 4; i += 1) h.batcher.enqueue(op());

    expect(h.flushes).toHaveLength(1);
    expect(h.flushes[0]!.reason).toBe('max-ops');
    expect(h.batcher.unsavedCount).toBe(0);
  });

  it('flushes at the time ceiling even while operations keep arriving', () => {
    const h = harness({ maxOps: 1000, intervalMs: 500 });
    h.batcher.enqueue(op());
    h.paint();
    expect(h.flushes, 'flushed before the interval elapsed').toHaveLength(0);

    h.at(500);
    h.paint();
    expect(h.flushes).toHaveLength(1);
    expect(h.flushes[0]!.reason).toBe('interval');
  });

  it('measures the interval from the OLDEST queued operation', () => {
    // From the newest instead, continuous typing would reset the timer on
    // every keystroke and the oldest edit would never be written.
    const h = harness({ maxOps: 1000, intervalMs: 500 });
    h.batcher.enqueue(op());
    for (let t = 100; t <= 400; t += 100) {
      h.at(t);
      h.batcher.enqueue(op());
      h.paint();
    }
    expect(h.flushes).toHaveLength(0);

    h.at(500);
    h.paint();
    expect(h.flushes).toHaveLength(1);
    expect(h.flushes[0]!.batch).toHaveLength(5);
  });

  it('never holds more than the ceiling, under a long typing burst', () => {
    const h = harness({ maxOps: 8, intervalMs: 500 });
    for (let i = 0; i < 100; i += 1) {
      h.batcher.enqueue(op());
      expect(h.batcher.unsavedCount).toBeLessThan(8);
    }
    expect(h.written()).toBe(96); // 12 full batches; 4 still queued
    expect(h.batcher.unsavedCount).toBe(4);
  });

  it('uses the bounds from core, which is where the product decision lives', () => {
    expect(PERSIST_FLUSH_MAX_OPS).toBe(64);
    expect(PERSIST_FLUSH_INTERVAL_MS).toBe(500);
  });
});

describe('scheduling', () => {
  it('does no work at enqueue time beyond an array push', () => {
    const h = harness();
    h.batcher.enqueue(op());
    expect(h.flushes).toHaveLength(0);
    expect(h.paintCount()).toBe(1);
  });

  it('asks for at most one post-paint callback per frame', () => {
    const h = harness();
    for (let i = 0; i < 20; i += 1) h.batcher.enqueue(op());
    expect(h.paintCount()).toBe(1);
  });

  it('keeps re-arming until the interval is due', () => {
    // Deliberately re-arms rather than relying on a timer: a busy main thread
    // delivers timers late, and late is exactly when it matters.
    const h = harness({ intervalMs: 500 });
    h.batcher.enqueue(op());
    for (let frame = 0; frame < 5; frame += 1) {
      h.advance(50);
      h.paint();
      expect(h.flushes).toHaveLength(0);
    }
    h.at(500);
    h.paint();
    expect(h.flushes).toHaveLength(1);
  });

  it('stops re-arming once the queue is empty', () => {
    const h = harness({ intervalMs: 100 });
    h.batcher.enqueue(op());
    h.at(100);
    h.paint();
    expect(h.flushes).toHaveLength(1);

    h.paint();
    expect(h.flushes).toHaveLength(1);
    expect(h.paintCount()).toBe(0);
  });
});

describe('explicit flush', () => {
  it('writes immediately, for visibilitychange and beforeunload', () => {
    // There is no next frame when the tab is going away.
    const h = harness({ intervalMs: 500 });
    h.batcher.enqueue(op());
    h.batcher.flush('visibility-change');

    expect(h.flushes).toHaveLength(1);
    expect(h.flushes[0]!.reason).toBe('visibility-change');
  });

  it('is a no-op when nothing is queued', () => {
    const h = harness();
    h.batcher.flush();
    expect(h.flushes).toHaveLength(0);
  });

  it('does not write the same operation twice', () => {
    const h = harness({ intervalMs: 100 });
    h.batcher.enqueue(op());
    h.batcher.flush();
    h.at(100);
    h.paint();
    expect(h.written()).toBe(1);
  });

  it('sends work enqueued during a flush to the NEXT batch', () => {
    const h = harness();
    const extra = op();
    const reentrant = new WriteBatcher<LoggedOperation>({
      now: () => 0,
      scheduleAfterPaint: () => {},
      flush: (batch) => {
        h.flushes.push({ batch, reason: 'explicit' });
        if (batch.length === 1) reentrant.enqueue(extra);
      },
    });

    reentrant.enqueue(op());
    reentrant.flush();
    expect(h.flushes[0]!.batch).toHaveLength(1);
    expect(reentrant.unsavedCount, 'reentrant op was swallowed').toBe(1);
  });
});

describe('unsaved count', () => {
  it('reports exactly what a crash would lose', () => {
    const h = harness({ maxOps: 100, intervalMs: 500 });
    expect(h.batcher.unsavedCount).toBe(0);
    h.batcher.enqueue(op());
    h.batcher.enqueue(op());
    expect(h.batcher.unsavedCount).toBe(2);
    h.batcher.flush();
    expect(h.batcher.unsavedCount).toBe(0);
  });
});

describe('flush failures', () => {
  it('does not lose the batch silently if the write throws', () => {
    // A quota error must not vanish. The batch is already swapped out, so the
    // caller owns retry — this test pins that the error propagates rather than
    // being swallowed inside the batcher.
    const failing = new WriteBatcher<LoggedOperation>({
      now: () => 0,
      scheduleAfterPaint: () => {},
      flush: () => {
        throw new Error('QuotaExceededError');
      },
    });
    failing.enqueue(op());
    expect(() => failing.flush()).toThrowError('QuotaExceededError');
  });
});

describe('mutation guard', () => {
  it('hands the flush a batch the caller cannot corrupt afterwards', () => {
    const h = harness({ maxOps: 2 });
    h.batcher.enqueue(op());
    h.batcher.enqueue(op());
    const batch = h.flushes[0]!.batch;
    h.batcher.enqueue(op());
    expect(batch, 'the flushed batch grew after being handed over').toHaveLength(2);
  });
});
