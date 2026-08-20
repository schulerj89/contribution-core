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

export interface SchedulerOptions {
  readonly view?: Window;
  /**
   * Replaces the MessageChannel hop that carries work past the frame boundary.
   *
   * Injected by tests so delivery is deterministic. Guessing at macrotask
   * ordering with `setTimeout(0)` is NOT a synchronization barrier for
   * MessagePort delivery — an earlier version of the test suite did exactly
   * that and failed roughly one run in twelve.
   */
  readonly postAfterFrame?: (run: () => void) => void;
  /**
   * Where a failing task is reported. A task that throws must not take the
   * rest of the batch with it.
   */
  readonly onError?: (error: unknown) => void;
}

/**
 * Surface the error without stopping the batch.
 *
 * Never rethrows synchronously — that would abort the remaining tasks, which is
 * the exact failure this handler exists to prevent. `reportError` is the
 * platform API for "this escaped, treat it as uncaught"; it reaches
 * `window.onerror` and error-reporting tooling. The microtask throw is the
 * fallback for environments that lack it.
 */
const defaultOnError = (error: unknown): void => {
  const report = (globalThis as { reportError?: (error: unknown) => void }).reportError;
  if (typeof report === 'function') report(error);
  else
    queueMicrotask(() => {
      throw error;
    });
};

export function createPostPaintScheduler(options: SchedulerOptions = {}): PostPaintScheduler {
  const view = options.view ?? (globalThis as unknown as Window);
  const onError = options.onError ?? defaultOnError;
  const injectedPost = options.postAfterFrame;

  const tasks: (() => void)[] = [];
  let scheduled = false;
  let disposed = false;
  // Created lazily: a scheduler whose environment has no rAF takes the timeout
  // fallback and never needs a channel. Assigning `onmessage` starts the port,
  // which refs the event loop and pins the closure until disposal.
  let channel: MessageChannel | null = null;

  const drain = (): void => {
    // Swap the queue first: a task that schedules more work must land in the
    // NEXT frame, not extend this one into the frame budget it was meant to
    // stay out of.
    const pending = tasks.splice(0, tasks.length);
    for (const task of pending) {
      // A task may dispose the scheduler — tearing down the editor, say. The
      // work queued behind it must not run against a destroyed host.
      if (disposed) return;
      try {
        task();
      } catch (error) {
        // One failing task (a storage quota error, say) must not silently drop
        // the React notification queued behind it, which would look like the
        // UI simply stopping.
        onError(error);
      }
    }
  };

  const runFromFrame = (): void => {
    scheduled = false;
    drain();
  };

  const postViaChannel = (): void => {
    if (disposed) return;
    if (!channel) {
      channel = new MessageChannel();
      channel.port1.onmessage = () => {
        if (!disposed) runFromFrame();
      };
    }
    channel.port2.postMessage(null);
  };

  const schedule = (task: () => void): void => {
    if (disposed) return;
    tasks.push(task);
    if (scheduled) return;
    scheduled = true;

    const raf = view.requestAnimationFrame?.bind(view);

    if (raf) {
      raf(injectedPost ? () => injectedPost(runFromFrame) : postViaChannel);
      return;
    }

    // jsdom, headless, and background-tab-like environments without rAF.
    // Ordering still holds; only the "after paint" guarantee is unavailable,
    // and there are no pixels there anyway.
    if (injectedPost) injectedPost(runFromFrame);
    else setTimeout(runFromFrame, 0);
  };

  return {
    schedule,
    flushSync: () => {
      if (disposed) return;
      // Deliberately does NOT clear `scheduled`. A frame may already be armed;
      // letting it stay armed means the next `schedule()` reuses it instead of
      // arming a second one. The armed frame drains an empty queue, which is a
      // no-op.
      drain();
    },
    dispose: () => {
      disposed = true;
      tasks.length = 0;
      if (channel) {
        channel.port1.onmessage = null;
        channel.port1.close();
        channel.port2.close();
        channel = null;
      }
    },
  };
}
