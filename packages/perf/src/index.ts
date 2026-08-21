/**
 * @contribution/perf — instrumentation.
 *
 * A leaf package: `core` does not import it, and it does not import a peer.
 * Everything platform-specific is INJECTED — `scheduleAfterPaint` comes from
 * the caller, which is how perf observes the editor's post-paint scheduler
 * without importing @contribution/dom (docs/ARCHITECTURE.md §1).
 *
 * Milestone 4 implements both measurement methods, the platform observers, and
 * JSON export, scenario generation, and baseline comparison.
 *
 * The one rule this package exists to enforce: a latency number is meaningless
 * without its method, scenario, and environment, so nothing here lets you
 * produce one without them.
 */

export * from './ring-buffer.js';
export * from './latency-probe.js';
export * from './platform-observers.js';
export * from './collector.js';
export * from './scenarios.js';
export * from './compare.js';
