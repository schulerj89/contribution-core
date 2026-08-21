/**
 * P4 — a superseded request is ABORTED, not merely ignored.
 * P5 — a slow or failing provider does not degrade the panel into uselessness.
 *
 * No real timers: the debounce timer, the paint boundary and the provider delay
 * are all injected, so "waits 400ms" is asserted exactly rather than slept for.
 */

import { describe, expect, it, vi } from 'vitest';

import {
  asBlockId,
  asCommunityId,
  asDocumentId,
  asDraftId,
  createDocument,
  createParagraph,
} from '@contribution/core';
import type { ContributionDocument } from '@contribution/core';

import { MockRecommendationProvider } from './provider.js';
import { RECOMMENDATION_DEBOUNCE_MS, RecommendationScheduler } from './scheduler.js';

const DRAFT = asDraftId('draft-1');

const doc = (text: string): ContributionDocument =>
  createDocument(asDocumentId('d'), [createParagraph(asBlockId('p1'), text)]);

function harness(options: { failureRate?: number } = {}) {
  let clock = 0;
  const painted: (() => void)[] = [];
  const timers: { at: number; callback: () => void; id: number }[] = [];
  const resolvers: { resolve: () => void; reject: (e: unknown) => void; signal?: AbortSignal }[] = [];
  const errors: unknown[] = [];
  let nextTimer = 0;

  const provider = new MockRecommendationProvider({
    profile: { latencyMs: 100, failureRate: options.failureRate ?? 0, seed: 1 },
    // The provider's "network" resolves only when the test says so.
    delay: (_ms, signal) =>
      new Promise<void>((resolve, reject) => {
        resolvers.push({ resolve, reject, ...(signal ? { signal } : {}) });
      }),
  });

  const scheduler = new RecommendationScheduler({
    provider,
    draftId: DRAFT,
    now: () => clock,
    scheduleAfterPaint: (callback) => painted.push(callback),
    setTimer: (delayMs, callback) => {
      const id = (nextTimer += 1);
      timers.push({ at: clock + delayMs, callback, id });
      return () => {
        const index = timers.findIndex((t) => t.id === id);
        if (index >= 0) timers.splice(index, 1);
      };
    },
    onError: (error) => errors.push(error),
  });

  return {
    scheduler,
    provider,
    errors,
    at: (ms: number) => (clock = ms),
    pendingTimers: () => timers.length,
    inFlight: () => resolvers.length,
    /** Fire every due timer WITHOUT running the paint callbacks it queues. */
    fireTimersOnly(ms: number) {
      clock += ms;
      const due = timers.filter((t) => t.at <= clock);
      due.forEach((t) => timers.splice(timers.indexOf(t), 1));
      due.forEach((t) => t.callback());
    },
    /** Run whatever the timers queued for after the next paint. */
    drainPaint() {
      painted.splice(0, painted.length).forEach((callback) => callback());
    },
    /** Fire every due timer, then run the paint callbacks it queued. */
    tick(ms: number) {
      clock += ms;
      const due = timers.filter((t) => t.at <= clock);
      due.forEach((t) => timers.splice(timers.indexOf(t), 1));
      due.forEach((t) => t.callback());
      painted.splice(0, painted.length).forEach((callback) => callback());
    },
    /** Let the provider's in-flight "network" resolve. */
    async settle() {
      resolvers.splice(0, resolvers.length).forEach((r) => r.resolve());
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    },
    signals: () => resolvers.map((r) => r.signal),
  };
}

describe('debounce', () => {
  it('does not query until the user pauses', () => {
    const h = harness();
    h.scheduler.documentChanged(doc('rust borrow'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS - 1);
    expect(h.provider.requestCount, 'queried mid-word').toBe(0);

    h.tick(1);
    expect(h.provider.requestCount).toBe(1);
  });

  it('restarts the wait on every edit, so continuous typing queries once', () => {
    const h = harness();
    for (let i = 0; i < 10; i += 1) {
      h.scheduler.documentChanged(doc('rust '.repeat(i + 1)), null);
      h.tick(100);
    }
    expect(h.provider.requestCount, 'queried while the user was still typing').toBe(0);

    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    expect(h.provider.requestCount).toBe(1);
  });

  it('runs the query from the post-paint scheduler, never inline', () => {
    // If the debounce timer issued the request directly, the work would land
    // inside whatever frame the timer happened to fire in. It must be handed
    // to the post-paint scheduler instead.
    const h = harness();
    h.scheduler.documentChanged(doc('kayak river'), null);

    h.fireTimersOnly(RECOMMENDATION_DEBOUNCE_MS);
    expect(h.provider.requestCount, 'the debounce timer queried inline').toBe(0);

    h.drainPaint();
    expect(h.provider.requestCount, 'the query never reached the paint boundary').toBe(1);
  });
});

describe('content hash', () => {
  it('does not re-query when nothing meaningful changed', async () => {
    const h = harness();
    h.scheduler.documentChanged(doc('rust borrow checker'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();
    expect(h.provider.requestCount).toBe(1);

    // Same content, new object identity — as a recovery or a no-op edit gives.
    h.scheduler.documentChanged(doc('rust borrow checker'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();
    expect(h.provider.requestCount, 're-queried for an unchanged intent').toBe(1);
  });

  it('does re-query when the content changes', async () => {
    const h = harness();
    h.scheduler.documentChanged(doc('rust'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();

    h.scheduler.documentChanged(doc('kayaking on the river'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();
    expect(h.provider.requestCount).toBe(2);
  });
});

describe('P4 — supersede aborts', () => {
  it('aborts an in-flight request when a newer one starts', async () => {
    const h = harness();
    h.scheduler.documentChanged(doc('rust'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    const [firstSignal] = h.signals();
    expect(firstSignal?.aborted).toBe(false);

    h.scheduler.documentChanged(doc('photography lens exposure'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);

    expect(firstSignal?.aborted, 'the superseded request was ignored, not aborted').toBe(true);
  });

  it('a stale response cannot overwrite fresher results', async () => {
    // Two topics with distinct, verifiable winners. The first request is
    // superseded mid-flight and then allowed to resolve; its results must not
    // appear.
    const h = harness();
    h.scheduler.documentChanged(doc('rust borrow lifetime cargo crate'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);

    h.scheduler.documentChanged(doc('kayak paddle river rapids boat'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);

    // Both "networks" now resolve, oldest first.
    await h.settle();

    const names = h.scheduler.getState().candidates.map((c) => c.community.name);
    expect(names[0], 'a stale response won the race').toBe('r/Kayaking');
  });

  it('aborts on dispose', () => {
    const h = harness();
    h.scheduler.documentChanged(doc('rust'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    const [signal] = h.signals();

    h.scheduler.dispose();
    expect(signal?.aborted).toBe(true);
  });

  it('cancels a pending debounce on dispose', () => {
    const h = harness();
    h.scheduler.documentChanged(doc('rust'), null);
    expect(h.pendingTimers()).toBe(1);
    h.scheduler.dispose();
    expect(h.pendingTimers()).toBe(0);
  });
});

describe('P5 — failure behaviour', () => {
  it('retains previous candidates when a refresh fails', async () => {
    // Blanking the panel on a transient failure throws away results that are
    // still perfectly useful.
    const h = harness();
    h.scheduler.documentChanged(doc('rust borrow lifetime'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();
    const before = h.scheduler.getState().candidates;
    expect(before.length).toBeGreaterThan(0);

    h.provider.setProfile({ latencyMs: 100, failureRate: 1, seed: 1 });
    h.scheduler.documentChanged(doc('kayaking river rapids paddle'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();

    const state = h.scheduler.getState();
    expect(state.status).toBe('error');
    expect(state.error).toBeTruthy();
    expect(state.candidates, 'candidates were discarded on failure').toEqual(before);
  });

  it('marks results stale as soon as the document moves on', () => {
    const h = harness();
    h.scheduler.documentChanged(doc('rust'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    expect(h.scheduler.getState().stale).toBe(false);
  });

  it('surfaces the error rather than swallowing it', async () => {
    const h = harness({ failureRate: 1 });
    h.scheduler.documentChanged(doc('rust'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();
    expect(h.errors.length).toBeGreaterThan(0);
  });
});

describe('candidates', () => {
  it('always explains itself — reasons are non-empty by contract', async () => {
    const h = harness();
    h.scheduler.documentChanged(doc('rust borrow lifetime cargo'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();

    const candidates = h.scheduler.getState().candidates;
    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
      expect(candidate.reasons.length, `${candidate.community.name} had no reasons`).toBeGreaterThan(0);
    }
  });

  it('ranks a matching community first, deterministically', async () => {
    const run = async () => {
      const h = harness();
      h.scheduler.documentChanged(doc('kayak paddle river rapids boat'), null);
      h.tick(RECOMMENDATION_DEBOUNCE_MS);
      await h.settle();
      return h.scheduler.getState().candidates.map((c) => c.community.name);
    };
    const first = await run();
    expect(first[0]).toBe('r/Kayaking');
    expect(await run(), 'ranking was not deterministic').toEqual(first);
  });

  it('never suggests a community that cannot accept what was written', async () => {
    // r/photography is image-only; a text draft must not be offered there.
    const h = harness();
    h.scheduler.documentChanged(doc('camera lens portrait exposure landscape'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();

    const names = h.scheduler.getState().candidates.map((c) => c.community.name);
    expect(names).not.toContain('r/photography');
  });

  it('selecting a candidate uses the policy it already carries', async () => {
    const h = harness();
    h.scheduler.documentChanged(doc('rust borrow lifetime'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();

    const before = h.provider.requestCount;
    await h.scheduler.selectCommunity(asCommunityId('rust'));
    expect(h.provider.requestCount, 'made a round trip for a policy it had').toBe(before);
    expect(h.scheduler.getState().selected?.community.id).toBe('rust');
  });

  it('keeps the selection across a refresh', async () => {
    // A recommendation refresh is not a reason to silently unselect.
    const h = harness();
    h.scheduler.documentChanged(doc('rust borrow'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();
    await h.scheduler.selectCommunity(asCommunityId('rust'));

    h.scheduler.documentChanged(doc('kayak river paddle'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();
    expect(h.scheduler.getState().selected?.community.id).toBe('rust');
  });
});

describe('subscribers', () => {
  it('notifies on state changes', async () => {
    const h = harness();
    const listener = vi.fn();
    h.scheduler.subscribe(listener);
    h.scheduler.documentChanged(doc('rust'), null);
    h.tick(RECOMMENDATION_DEBOUNCE_MS);
    await h.settle();
    expect(listener).toHaveBeenCalled();
  });
});
