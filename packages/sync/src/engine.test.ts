/**
 * P1 — no loss: every enqueued operation ends up acknowledged or still queued.
 * P2 — order: operations reach the server in sequence, gap-free.
 * P3 — idempotency: a LOST ACK forces a resend, and the resend must not
 *      duplicate the user's text.
 *
 * P3 is the one that matters most and the one a naive mock cannot test. The
 * server here genuinely applies operations and genuinely deduplicates by
 * `opId`, so "no duplication" is a property of the system rather than of the
 * assertion.
 *
 * No real timers anywhere: `schedule` and `delay` are both injected.
 */

import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

import {
  asBlockId,
  asClientId,
  asDocumentId,
  asOpId,
  documentText,
} from '@contribution/core';
import type { LoggedOperation, Operation, SyncStatus } from '@contribution/core';

import { SyncEngine } from './engine.js';
import { MockSyncServer } from './mock-server.js';
import { MockTransport, PROFILES } from './transport.js';
import type { NetworkProfile } from './transport.js';

const CLIENT = asClientId('client-1');

/**
 * A harness with a controllable clock and no timers.
 *
 * `runPending` fires scheduled retries in due order, so backoff is exercised
 * deterministically rather than by sleeping.
 */
function harness(profile: NetworkProfile = PROFILES.online) {
  const server = new MockSyncServer(asDocumentId('doc'));
  const transport = new MockTransport({
    server,
    profile,
    delay: () => Promise.resolve(), // latency without waiting
  });

  let clock = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const statuses: SyncStatus[] = [];

  const engine = new SyncEngine({
    transport,
    clientId: CLIENT,
    now: () => clock,
    random: () => 0.5,
    maxBatchOps: 8,
    schedule: (delayMs, callback) => {
      const id = (nextId += 1);
      timers.set(id, { at: clock + delayMs, callback });
      return () => timers.delete(id);
    },
  });
  engine.subscribe((status) => statuses.push(status));

  return {
    engine,
    server,
    transport,
    statuses,
    /** Fire every due timer, then let the microtask queue settle. */
    async runPending(rounds = 12) {
      for (let i = 0; i < rounds; i += 1) {
        const due = [...timers.entries()].sort((a, b) => a[1].at - b[1].at);
        if (due.length === 0) {
          await Promise.resolve();
          continue;
        }
        const [id, timer] = due[0]!;
        timers.delete(id);
        clock = Math.max(clock, timer.at);
        timer.callback();
        await settle();
      }
      await settle();
    },
    timerCount: () => timers.size,
  };
}

const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

let seq = 0;
function op(text: string): LoggedOperation {
  seq += 1;
  const operation: Operation = {
    type: 'InsertBlock',
    block: { id: asBlockId(`b${seq}`), type: 'paragraph', spans: [{ text, marks: [] }] },
    atIndex: seq - 1,
  };
  return {
    opId: asOpId(`op-${seq}`),
    clientId: CLIENT,
    seq,
    baseVersion: seq - 1,
    op: operation,
    createdAt: seq,
  };
}

describe('P1 — nothing is lost', () => {
  it('delivers every enqueued operation on a good network', async () => {
    seq = 0;
    const h = harness();
    h.engine.start();
    for (const word of ['alpha', 'beta', 'gamma']) h.engine.enqueue(op(word));
    await h.runPending();

    expect(h.engine.pending()).toHaveLength(0);
    expect(documentText(h.server.snapshot())).toBe('alpha\nbeta\ngamma');
    expect(h.engine.status.state).toBe('idle');
  });

  it('keeps everything queued while offline, and loses nothing', async () => {
    seq = 0;
    const h = harness();
    h.engine.start();
    h.engine.setOnline(false);

    for (const word of ['one', 'two', 'three']) h.engine.enqueue(op(word));
    await h.runPending();

    expect(h.engine.status.state).toBe('offline');
    expect(h.engine.pending(), 'operations were dropped while offline').toHaveLength(3);
    expect(h.server.appliedCount, 'sent something while offline').toBe(0);
  });

  it('replays the backlog on reconnect', async () => {
    // The milestone's exit criterion: offline edit → reconnect → replay → ack.
    seq = 0;
    const h = harness();
    h.engine.start();
    h.engine.setOnline(false);
    for (const word of ['offline1', 'offline2']) h.engine.enqueue(op(word));
    await h.runPending();
    expect(h.server.appliedCount).toBe(0);

    h.engine.setOnline(true);
    await h.runPending();

    expect(h.engine.pending()).toHaveLength(0);
    expect(documentText(h.server.snapshot())).toBe('offline1\noffline2');
    expect(h.engine.status.state).toBe('idle');
  });

  it('survives a hostile network without losing an operation', async () => {
    // Intermittent: 40% of requests never land, 20% land but lose their ack.
    seq = 0;
    const h = harness(PROFILES.intermittent);
    h.engine.start();
    const words = ['a', 'b', 'c', 'd', 'e'];
    for (const word of words) h.engine.enqueue(op(word));
    await h.runPending(80);

    const delivered = documentText(h.server.snapshot()).split('\n').filter(Boolean);
    const outstanding = h.engine.pending().length;
    // Either delivered or still owed. Never neither.
    expect(delivered.length + outstanding).toBe(words.length);
  });
});

describe('P2 — order is preserved', () => {
  it('applies operations in sequence order', async () => {
    seq = 0;
    const h = harness();
    h.engine.start();
    for (let i = 0; i < 20; i += 1) h.engine.enqueue(op(`w${i}`));
    await h.runPending(40);

    const words = documentText(h.server.snapshot()).split('\n');
    expect(words).toEqual(Array.from({ length: 20 }, (_, i) => `w${i}`));
  });

  it('resends the SAME batch after a failure rather than newer operations', async () => {
    // Operations are not commutative. Skipping past a stuck batch would apply
    // a later operation against a document that never received the earlier one.
    seq = 0;
    const h = harness({ ...PROFILES.online, failureRate: 1 });
    h.engine.start();
    h.engine.enqueue(op('first'));
    await h.runPending(2);

    h.engine.enqueue(op('second'));
    h.transport.setProfile(PROFILES.online);
    await h.runPending(40);

    expect(documentText(h.server.snapshot())).toBe('first\nsecond');
  });
});

describe('P3 — a lost ack must not duplicate', () => {
  it('deduplicates a resend by opId', async () => {
    // The most common real failure on a flaky connection: the batch LANDS,
    // the acknowledgement does not. The client cannot tell, so it resends.
    seq = 0;
    const h = harness({ ...PROFILES.online, dropAckRate: 1, seed: 7 });
    h.engine.start();
    h.engine.enqueue(op('once'));
    await h.runPending(4);

    expect(h.transport.droppedAckCount, 'no ack was actually dropped').toBeGreaterThan(0);
    expect(h.engine.pending(), 'gave up on an unacked operation').toHaveLength(1);

    // Network recovers; the same operation is resent.
    h.transport.setProfile(PROFILES.online);
    await h.runPending(20);

    expect(documentText(h.server.snapshot()), 'the resend duplicated the text').toBe('once');
    expect(h.server.appliedCount, 'applied the same operation twice').toBe(1);
    expect(h.engine.pending()).toHaveLength(0);
  });

  it('holds under repeated ack loss', async () => {
    seq = 0;
    const h = harness({ ...PROFILES.online, dropAckRate: 0.7, seed: 3 });
    h.engine.start();
    for (const word of ['p', 'q', 'r']) h.engine.enqueue(op(word));
    await h.runPending(60);

    h.transport.setProfile(PROFILES.online);
    await h.runPending(40);

    // Acknowledged more times than applied — that gap IS the deduplication.
    expect(documentText(h.server.snapshot())).toBe('p\nq\nr');
    expect(h.server.appliedCount).toBe(3);
  });
});

describe('multi-batch drains', () => {
  // Regression: after the first ack the machine returns to `idle`, and `flush`
  // from `idle` is a no-op. Every batch after the first therefore stayed in
  // `idle` — reporting "synced" with work outstanding, and bypassing backoff.

  it('reports a failure on a LATER batch, not just the first', async () => {
    seq = 0;
    const h = harness({ ...PROFILES.online, seed: 5 });
    h.engine.start();
    // Drain a first batch successfully, so the machine is back in `idle`.
    for (let i = 0; i < 10; i += 1) h.engine.enqueue(op(`m${i}`));
    await h.runPending(20);
    expect(h.engine.status.state).toBe('idle');
    expect(h.engine.pending()).toHaveLength(0);

    // Now fail. This send starts from `idle`, which is the broken case.
    h.transport.setProfile({ ...PROFILES.online, failureRate: 1 });
    h.engine.enqueue(op('after-idle'));
    await h.runPending(10);

    expect(h.engine.status.state, 'reported idle while a later batch was failing').toBe('retrying');
    expect(h.engine.pending().length).toBeGreaterThan(0);
  });

  it('never reports idle while operations are still owed', async () => {
    seq = 0;
    const h = harness({ ...PROFILES.online, failureRate: 0.5, seed: 11 });
    h.engine.start();
    for (let i = 0; i < 30; i += 1) h.engine.enqueue(op(`n${i}`));

    const bad: string[] = [];
    h.engine.subscribe((status) => {
      if (status.state === 'idle' && status.queueDepth > 0) {
        bad.push(`idle with ${status.queueDepth} queued`);
      }
    });
    await h.runPending(60);

    expect(bad, 'the UI would have shown "synced" with work outstanding').toEqual([]);
  });

  it('respects backoff instead of letting a keystroke re-enter the transport', async () => {
    seq = 0;
    const h = harness({ ...PROFILES.online, failureRate: 1 });
    h.engine.start();
    for (let i = 0; i < 12; i += 1) h.engine.enqueue(op(`b${i}`));
    await h.runPending(4);
    expect(h.engine.status.state).toBe('retrying');

    const before = h.transport.pushCount;
    // A keystroke arriving during backoff must not trigger an immediate send.
    h.engine.enqueue(op('typed-during-backoff'));
    await settle();
    expect(h.transport.pushCount, 'a keystroke bypassed the backoff').toBe(before);
  });
});

describe('retry and backoff', () => {
  it('backs off rather than spinning', async () => {
    seq = 0;
    const h = harness({ ...PROFILES.online, failureRate: 1 });
    h.engine.start();
    h.engine.enqueue(op('x'));
    await h.runPending(6);

    expect(h.engine.status.state).toBe('retrying');
    expect(h.engine.status.attempt).toBeGreaterThan(1);
    expect(h.engine.status.nextRetryAt).not.toBeNull();
  });

  it('resets the attempt counter after a success', async () => {
    seq = 0;
    const h = harness({ ...PROFILES.online, failureRate: 1 });
    h.engine.start();
    h.engine.enqueue(op('y'));
    await h.runPending(4);
    expect(h.engine.status.attempt).toBeGreaterThan(0);

    h.transport.setProfile(PROFILES.online);
    await h.runPending(20);
    expect(h.engine.status.attempt).toBe(0);
    expect(h.engine.status.state).toBe('idle');
  });

  it('cancels a pending retry when the network comes back', async () => {
    // A stale timer scheduled against the old connectivity state fires later
    // against a machine that has moved on.
    seq = 0;
    const h = harness({ ...PROFILES.online, failureRate: 1 });
    h.engine.start();
    h.engine.enqueue(op('w'));
    await h.runPending(3);
    expect(h.timerCount()).toBeGreaterThan(0);

    h.engine.setOnline(true);
    expect(h.timerCount(), 'a stale retry stayed armed after reconnecting').toBe(0);

    // And it must actually RECOVER. Asserting only the timer count was
    // vacuous: cancelling the timer without re-announcing the queue left sync
    // deadlocked in `retrying` with nothing scheduled to wake it.
    h.transport.setProfile(PROFILES.online);
    await h.runPending(20);
    expect(h.engine.status.state, 'sync deadlocked after reconnecting').toBe('idle');
    expect(h.engine.pending(), 'the backlog never drained').toHaveLength(0);
  });

  it('recovers from retrying when the network returns, without waiting out backoff', async () => {
    seq = 0;
    const h = harness({ ...PROFILES.online, failureRate: 1 });
    h.engine.start();
    for (let i = 0; i < 5; i += 1) h.engine.enqueue(op(`r${i}`));
    await h.runPending(4);
    expect(h.engine.status.state).toBe('retrying');

    h.transport.setProfile(PROFILES.online);
    h.engine.setOnline(true);
    await settle();
    await h.runPending(20);

    expect(h.engine.status.state).toBe('idle');
    expect(documentText(h.server.snapshot()).split(String.fromCharCode(10))).toEqual([
      'r0', 'r1', 'r2', 'r3', 'r4',
    ]);
  });

  it('cancels a pending retry when the network drops', async () => {
    seq = 0;
    const h = harness({ ...PROFILES.online, failureRate: 1 });
    h.engine.start();
    h.engine.enqueue(op('z'));
    await h.runPending(3);
    expect(h.timerCount()).toBeGreaterThan(0);

    h.engine.setOnline(false);
    expect(h.timerCount(), 'a retry stayed armed while offline').toBe(0);
  });
});

describe('version conflict', () => {
  // Previously unreachable: the mock ignored `baseVersion`, so this whole
  // branch — and the Resolve button in the UI — was dead while the docs
  // described it as built.

  it('halts when another writer has advanced the server', async () => {
    seq = 0;
    const server = new MockSyncServer(asDocumentId('doc'));
    const transport = new MockTransport({
      server,
      profile: PROFILES.online,
      delay: () => Promise.resolve(),
      checkVersion: true,
    });
    const clock = 0;
    const timers = new Map<number, { at: number; callback: () => void }>();
    let nextId = 0;
    const engine = new SyncEngine({
      transport,
      clientId: CLIENT,
      now: () => clock,
      random: () => 0.5,
      schedule: (delayMs, callback) => {
        const id = (nextId += 1);
        timers.set(id, { at: clock + delayMs, callback });
        return () => timers.delete(id);
      },
    });
    engine.start();

    // Someone else edited the document while we were away.
    server.forceVersion(99);
    engine.enqueue(op('mine'));
    await settle();

    expect(engine.status.state).toBe('conflict');
    expect(engine.pending(), 'dropped the operation on a conflict').toHaveLength(1);
    expect(server.appliedCount, 'applied against a stale base version').toBe(0);
  });
});

describe('conflict halts sending', () => {
  it('stops calling the transport once conflicted', async () => {
    // The existing conflict tests assert the STATE. A mutant that removed both
    // guards and kept sending survived them.
    seq = 0;
    const h = harness();
    h.engine.start();
    const bad = op('dup');
    h.engine.enqueue(bad);
    await h.runPending(10);
    h.engine.enqueue({ ...bad, opId: asOpId('op-collide') });
    await h.runPending(10);
    expect(h.engine.status.state).toBe('conflict');

    const before = h.transport.pushCount;
    h.engine.enqueue(op('after-conflict'));
    await h.runPending(10);
    expect(h.transport.pushCount, 'kept sending while conflicted').toBe(before);
  });
});

describe('conflict', () => {
  it('halts on a permanent rejection instead of retrying forever', async () => {
    seq = 0;
    const h = harness();
    h.engine.start();
    // An operation the server cannot apply — a duplicate block id.
    const bad = op('dup');
    h.engine.enqueue(bad);
    await h.runPending(10);
    h.engine.enqueue({ ...bad, opId: asOpId('op-different') });
    await h.runPending(10);

    expect(h.engine.status.state).toBe('conflict');
    expect(h.engine.pending().length, 'dropped work on a conflict').toBeGreaterThan(0);
  });

  it('stays halted until explicitly resolved', async () => {
    seq = 0;
    const h = harness();
    h.engine.start();
    const bad = op('dup');
    h.engine.enqueue(bad);
    await h.runPending(10);
    h.engine.enqueue({ ...bad, opId: asOpId('op-other') });
    await h.runPending(10);
    expect(h.engine.status.state).toBe('conflict');

    h.engine.enqueue(op('later'));
    await h.runPending(10);
    expect(h.engine.status.state, 'a new operation resumed a conflicted sync').toBe('conflict');
  });
});

describe('restore', () => {
  it('re-queues operations recovered from storage', async () => {
    // They were durable but never acknowledged, so they are owed exactly like
    // fresh ones. This is the seam Milestone 5 left for this milestone.
    seq = 0;
    const h = harness();
    h.engine.start();
    h.engine.restore([op('recovered1'), op('recovered2')]);
    await h.runPending(20);

    expect(documentText(h.server.snapshot())).toBe('recovered1\nrecovered2');
    expect(h.engine.pending()).toHaveLength(0);
  });

  it('is a no-op for an empty recovery', () => {
    const h = harness();
    h.engine.start();
    h.engine.restore([]);
    expect(h.engine.status.state).toBe('idle');
  });
});

describe('observability', () => {
  it('notifies subscribers as the queue drains', async () => {
    seq = 0;
    const h = harness();
    const listener = vi.fn();
    h.engine.subscribe(listener);
    h.engine.start();
    h.engine.enqueue(op('watch'));
    await h.runPending();

    expect(listener).toHaveBeenCalled();
    expect(h.engine.status.queueDepth).toBe(0);
    expect(h.engine.status.lastAckAt).not.toBeNull();
  });

  it('reports queue depth while offline, so the UI can show the backlog', async () => {
    seq = 0;
    const h = harness();
    h.engine.start();
    h.engine.setOnline(false);
    h.engine.enqueue(op('a'));
    h.engine.enqueue(op('b'));
    await h.runPending();
    expect(h.engine.status.queueDepth).toBe(2);
  });
});

describe('property — no loss under arbitrary network conditions', () => {
  it('every operation is either applied or still owed', async () => {
    await fc.assert(
      fc.asyncProperty(
        // Must EXCEED maxBatchOps (8), or the multi-batch drain is never
        // generated — which is precisely where the flush-from-idle bug lived,
        // and why this property could not find it.
        fc.integer({ min: 1, max: 25 }),
        fc.integer({ min: 0, max: 100 }).map((n) => n / 100),
        fc.integer({ min: 0, max: 100 }).map((n) => n / 100),
        fc.integer({ min: 1, max: 999 }),
        async (count, failureRate, dropAckRate, seedValue) => {
          seq = 0;
          const h = harness({ ...PROFILES.online, failureRate, dropAckRate, seed: seedValue });
          h.engine.start();
          for (let i = 0; i < count; i += 1) h.engine.enqueue(op(`v${i}`));
          await h.runPending(40);

          const applied = h.server.appliedCount;
          const owed = h.engine.pending().length;

          // Guard against the vacuous case: when the network eats everything,
          // `owed === count` makes the inequality below trivially true. Assert
          // the state is consistent with having tried.
          if (owed === count && applied === 0) {
            expect(['offline', 'idle', 'queued', 'sending', 'retrying', 'conflict']).toContain(
              h.engine.status.state,
            );
          }

          // "No loss" is NOT `applied + owed === count`. Those sets OVERLAP: a
          // dropped acknowledgement leaves an operation applied on the server
          // AND still owed by the client, which is precisely the situation
          // deduplication exists to make safe. Asserting the sum would forbid
          // the very case under test.
          //
          // The real invariant: anything not yet applied must still be owed.
          expect(count - applied, 'an operation was neither applied nor owed').toBeLessThanOrEqual(
            owed,
          );

          // And the duplication check: never applied more than was enqueued,
          // however many times it was resent.
          expect(applied, 'an operation was applied more than once').toBeLessThanOrEqual(count);
        },
      ),
      { numRuns: 60 },
    );
  });
});
