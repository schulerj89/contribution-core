/**
 * The post-paint scheduler.
 *
 * Everything that is not "the character on screen" runs here: persistence,
 * sync, recommendations, React notification, metrics.
 *
 * `requestAnimationFrame` ALONE IS NOT ENOUGH — rAF callbacks run *before* the
 * frame is composited, so work scheduled there lands inside the frame we are
 * trying to protect. Pairing it with a MessageChannel post yields a task that
 * runs after the frame instead. This is the same trick the latency probe uses
 * to estimate presentation time (docs/PERFORMANCE.md, method A).
 */

export interface PostPaintScheduler {
  /** Queue work for after the next paint. Repeated calls in one frame coalesce. */
  schedule(task: () => void): void;
  /** Run everything queued right now. For tests and `beforeunload`. */
  flushSync(): void;
  dispose(): void;
}

export function createPostPaintScheduler(view: Window = globalThis as unknown as Window): PostPaintScheduler {
  const tasks: (() => void)[] = [];
  let scheduled = false;
  let disposed = false;

  const channel = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;

  const run = (): void => {
    scheduled = false;
    // Swap the queue first: a task that schedules more work must land in the
    // NEXT frame, not extend this one into the frame budget it was meant to
    // stay out of.
    const pending = tasks.splice(0, tasks.length);
    for (const task of pending) task();
  };

  if (channel) {
    channel.port1.onmessage = () => {
      if (!disposed) run();
    };
  }

  const schedule = (task: () => void): void => {
    if (disposed) return;
    tasks.push(task);
    if (scheduled) return;
    scheduled = true;

    const raf = view.requestAnimationFrame?.bind(view);
    if (raf && channel) {
      raf(() => channel.port2.postMessage(null));
    } else {
      // jsdom and headless environments without rAF. Ordering still holds;
      // only the "after paint" guarantee is unavailable, and there are no
      // pixels there anyway.
      setTimeout(run, 0);
    }
  };

  return {
    schedule,
    flushSync: () => {
      scheduled = false;
      run();
    },
    dispose: () => {
      disposed = true;
      tasks.length = 0;
      if (channel) {
        channel.port1.onmessage = null;
        channel.port1.close();
        channel.port2.close();
      }
    },
  };
}
