/**
 * The post-paint scheduler.
 *
 * Two lessons are baked into how this file is written:
 *
 * 1. NO TIMER GUESSING. An earlier version awaited `setTimeout(0)` and hoped a
 *    MessagePort message had arrived by then. That is not a synchronization
 *    barrier, and the file failed about one run in twelve. Delivery is now
 *    injected via `postAfterFrame`, so every test below is deterministic.
 *
 * 2. Covering a line is not testing it. The earlier version reached 100%
 *    coverage while the entire MessageChannel mechanism — the reason this
 *    module exists — could be deleted without a single failure. The
 *    "real transport" test at the bottom is what closes that hole.
 *
 * Deliberately NOT a jsdom environment: jsdom does not implement
 * MessageChannel, so `MessageChannel` here is Node's `worker_threads` port
 * either way. The pragma would have implied a browser guarantee that is not
 * present.
 */

import { describe, expect, it, vi } from 'vitest';
import { createPostPaintScheduler } from './scheduler.js';

/**
 * A test double for the browser's frame + post-paint sequence.
 *
 * `paint()` fires the animation frame; `deliver()` runs the post-frame task.
 * Keeping them separate is what lets a test assert that work does NOT run
 * between the two — the window where a naive rAF-only scheduler would act.
 */
function fakeFrames() {
  let frameCallbacks: FrameRequestCallback[] = [];
  let posted: (() => void)[] = [];

  return {
    options: {
      view: {
        requestAnimationFrame: (callback: FrameRequestCallback) => {
          frameCallbacks.push(callback);
          return frameCallbacks.length;
        },
      } as unknown as Window,
      postAfterFrame: (run: () => void) => posted.push(run),
    },
    paint() {
      const pending = frameCallbacks;
      frameCallbacks = [];
      pending.forEach((callback) => callback(0));
    },
    deliver() {
      const pending = posted;
      posted = [];
      pending.forEach((run) => run());
    },
    frameRequests: () => frameCallbacks.length,
    postedCount: () => posted.length,
  };
}

describe('post-paint timing', () => {
  it('runs the task after the frame, not during it', () => {
    const frames = fakeFrames();
    const scheduler = createPostPaintScheduler(frames.options);
    const task = vi.fn();

    scheduler.schedule(task);
    expect(task, 'ran synchronously at schedule time').not.toHaveBeenCalled();

    frames.paint();
    // The rAF callback has run and posted, but the post-frame task has not.
    // This is exactly the window in which an rAF-only scheduler would have
    // done its work — inside the frame.
    expect(task, 'ran inside the animation frame').not.toHaveBeenCalled();
    expect(frames.postedCount()).toBe(1);

    frames.deliver();
    expect(task).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  it('coalesces everything scheduled in one frame into a single frame request', () => {
    const frames = fakeFrames();
    const scheduler = createPostPaintScheduler(frames.options);
    const tasks = [vi.fn(), vi.fn(), vi.fn()];

    tasks.forEach((task) => scheduler.schedule(task));
    expect(frames.frameRequests(), 'one frame request per scheduled task').toBe(1);

    frames.paint();
    frames.deliver();
    tasks.forEach((task) => expect(task).toHaveBeenCalledTimes(1));
    scheduler.dispose();
  });

  it('runs tasks in the order they were scheduled', () => {
    const frames = fakeFrames();
    const scheduler = createPostPaintScheduler(frames.options);
    const order: number[] = [];

    [1, 2, 3].forEach((n) => scheduler.schedule(() => order.push(n)));
    frames.paint();
    frames.deliver();

    expect(order).toEqual([1, 2, 3]);
    scheduler.dispose();
  });

  it('defers work scheduled DURING a flush to the next frame', () => {
    // The queue is swapped before running. Without that, a task that schedules
    // more work would extend the current batch indefinitely.
    const frames = fakeFrames();
    const scheduler = createPostPaintScheduler(frames.options);
    const order: string[] = [];

    scheduler.schedule(() => {
      order.push('first');
      scheduler.schedule(() => order.push('reentrant'));
    });

    frames.paint();
    frames.deliver();
    expect(order).toEqual(['first']);

    frames.paint();
    frames.deliver();
    expect(order).toEqual(['first', 'reentrant']);
    scheduler.dispose();
  });

  it('arms a fresh frame for work queued after a flush', () => {
    const frames = fakeFrames();
    const scheduler = createPostPaintScheduler(frames.options);
    const second = vi.fn();

    scheduler.schedule(() => {});
    frames.paint();
    frames.deliver();

    scheduler.schedule(second);
    expect(frames.frameRequests(), 'did not re-arm after flushing').toBe(1);
    frames.paint();
    frames.deliver();
    expect(second).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });
});

describe('failure isolation', () => {
  it('a throwing task does not drop the work queued behind it', () => {
    // This queue carries persistence, sync, and the React notification. One
    // task throwing on a storage quota error must not silently stop the UI
    // from updating.
    const frames = fakeFrames();
    const onError = vi.fn();
    const scheduler = createPostPaintScheduler({ ...frames.options, onError });
    const after = vi.fn();

    scheduler.schedule(() => {
      throw new Error('quota exceeded');
    });
    scheduler.schedule(after);

    frames.paint();
    frames.deliver();

    expect(after, 'a later task was dropped because an earlier one threw').toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as Error).message).toBe('quota exceeded');
    scheduler.dispose();
  });

  it('reports an unhandled task error rather than swallowing it', () => {
    // Without a default reporter, a failing persistence or sync task would
    // vanish silently — the batch would keep going and nobody would know.
    const reported: unknown[] = [];
    vi.stubGlobal('reportError', (error: unknown) => reported.push(error));
    try {
      const frames = fakeFrames();
      const scheduler = createPostPaintScheduler(frames.options);
      const after = vi.fn();

      scheduler.schedule(() => {
        throw new Error('unreported');
      });
      scheduler.schedule(after);
      frames.paint();
      frames.deliver();

      expect(reported).toHaveLength(1);
      expect((reported[0] as Error).message).toBe('unreported');
      expect(after).toHaveBeenCalledTimes(1);
      scheduler.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('recovers on the next frame after a failure', () => {
    const frames = fakeFrames();
    const scheduler = createPostPaintScheduler({ ...frames.options, onError: () => {} });
    const later = vi.fn();

    scheduler.schedule(() => {
      throw new Error('boom');
    });
    frames.paint();
    frames.deliver();

    scheduler.schedule(later);
    frames.paint();
    frames.deliver();
    expect(later).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });
});

describe('flushSync', () => {
  it('runs pending work immediately, for beforeunload', () => {
    const frames = fakeFrames();
    const scheduler = createPostPaintScheduler(frames.options);
    const task = vi.fn();

    scheduler.schedule(task);
    scheduler.flushSync();
    expect(task).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  it('leaves the queue empty so a later frame does not run tasks twice', () => {
    const frames = fakeFrames();
    const scheduler = createPostPaintScheduler(frames.options);
    const task = vi.fn();

    scheduler.schedule(task);
    scheduler.flushSync();
    frames.paint();
    frames.deliver();

    expect(task).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  it('does not arm a second frame when one is already pending', () => {
    // flushSync must leave `scheduled` alone. Clearing it would make the next
    // schedule() arm a second frame while the first is still in flight.
    const frames = fakeFrames();
    const scheduler = createPostPaintScheduler(frames.options);

    scheduler.schedule(() => {});
    scheduler.flushSync();
    scheduler.schedule(() => {});

    expect(frames.frameRequests()).toBe(1);
    scheduler.dispose();
  });

  it('does nothing after disposal', () => {
    const frames = fakeFrames();
    const scheduler = createPostPaintScheduler(frames.options);
    const task = vi.fn();

    scheduler.schedule(task);
    scheduler.dispose();
    scheduler.flushSync();
    expect(task).not.toHaveBeenCalled();
  });
});

describe('dispose', () => {
  it('drops queued work rather than running it after teardown', () => {
    const frames = fakeFrames();
    const scheduler = createPostPaintScheduler(frames.options);
    const task = vi.fn();

    scheduler.schedule(task);
    scheduler.dispose();
    frames.paint();
    frames.deliver();

    expect(task).not.toHaveBeenCalled();
  });

  it('stops the rest of the batch when a task disposes mid-flush', () => {
    // A post-paint task may tear down the editor. The metrics and notification
    // tasks behind it would then run against a detached host.
    const frames = fakeFrames();
    const scheduler = createPostPaintScheduler(frames.options);
    const after = vi.fn();

    scheduler.schedule(() => scheduler.dispose());
    scheduler.schedule(after);

    frames.paint();
    frames.deliver();
    expect(after, 'ran after the scheduler was disposed').not.toHaveBeenCalled();
  });

  it('ignores scheduling after disposal, on both the frame and fallback paths', () => {
    const frames = fakeFrames();
    const withFrames = createPostPaintScheduler(frames.options);
    const a = vi.fn();
    withFrames.dispose();
    withFrames.schedule(a);
    frames.paint();
    frames.deliver();
    expect(a).not.toHaveBeenCalled();

    // The no-rAF fallback is a separate branch and needs its own check.
    const posted: (() => void)[] = [];
    const withoutFrames = createPostPaintScheduler({
      view: {} as unknown as Window,
      postAfterFrame: (run) => posted.push(run),
    });
    const b = vi.fn();
    withoutFrames.dispose();
    withoutFrames.schedule(b);
    posted.forEach((run) => run());
    expect(b).not.toHaveBeenCalled();
  });

  it('is idempotent', () => {
    const scheduler = createPostPaintScheduler(fakeFrames().options);
    scheduler.dispose();
    expect(() => scheduler.dispose()).not.toThrow();
  });
});

describe('environments without requestAnimationFrame', () => {
  it('still runs tasks, in order, via the fallback', () => {
    const posted: (() => void)[] = [];
    const scheduler = createPostPaintScheduler({
      view: {} as unknown as Window,
      postAfterFrame: (run) => posted.push(run),
    });
    const order: number[] = [];

    scheduler.schedule(() => order.push(1));
    scheduler.schedule(() => order.push(2));
    expect(order).toEqual([]);

    posted.forEach((run) => run());
    expect(order).toEqual([1, 2]);
    scheduler.dispose();
  });
});

describe('the real transport', () => {
  it('actually carries work across a MessageChannel, not just any async hop', async () => {
    // Without this, the whole MessageChannel mechanism could be replaced by a
    // bare setTimeout and every other test in this file would still pass —
    // which is exactly what happened before.
    const RealMessageChannel = globalThis.MessageChannel;
    const posts: unknown[] = [];

    class RecordingMessageChannel extends RealMessageChannel {
      constructor() {
        super();
        const originalPost = this.port2.postMessage.bind(this.port2);
        this.port2.postMessage = (message: unknown) => {
          posts.push(message);
          return originalPost(message);
        };
      }
    }

    vi.stubGlobal('MessageChannel', RecordingMessageChannel);
    try {
      let frameCallback: FrameRequestCallback | null = null;
      const scheduler = createPostPaintScheduler({
        view: {
          requestAnimationFrame: (callback: FrameRequestCallback) => {
            frameCallback = callback;
            return 1;
          },
        } as unknown as Window,
      });

      const task = vi.fn();
      scheduler.schedule(task);
      expect(posts, 'posted before the frame').toHaveLength(0);

      frameCallback!(0);
      expect(posts, 'the frame callback did not post to a MessageChannel').toHaveLength(1);
      expect(task, 'ran synchronously from the frame callback').not.toHaveBeenCalled();

      // Real port delivery: wait for the condition, never for a fixed timeout.
      await vi.waitFor(() => expect(task).toHaveBeenCalledTimes(1));
      scheduler.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not create a channel when the frame path is never taken', () => {
    // Assigning `onmessage` starts the port, which refs the event loop and
    // pins the closure. A scheduler in a no-rAF environment should not pay it.
    const created = vi.fn();
    const RealMessageChannel = globalThis.MessageChannel;
    class CountingMessageChannel extends RealMessageChannel {
      constructor() {
        super();
        created();
      }
    }

    vi.stubGlobal('MessageChannel', CountingMessageChannel);
    try {
      const scheduler = createPostPaintScheduler({ view: {} as unknown as Window });
      scheduler.schedule(() => {});
      expect(created).not.toHaveBeenCalled();
      scheduler.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
