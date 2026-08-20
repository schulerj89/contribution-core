/**
 * Optional instrumentation hook.
 *
 * Core does NOT import @contribution/perf. A core that imports its own profiler
 * cannot be benchmarked honestly (the profiler's cost is inside the thing being
 * measured) and cannot be embedded by a host with its own telemetry. So the
 * dependency is inverted: perf injects a probe, core calls it if present.
 *
 * Implementations must be allocation-free and must not throw. Core will not
 * wrap calls in try/catch — doing so would add cost to the hot path to defend
 * against a bug in the profiler.
 */

import type { OperationType } from './operations.js';

export interface CoreProbe {
  /** Called with the duration of `apply`, in milliseconds. */
  onApply(opType: OperationType, durationMs: number): void;
}

/**
 * No-op default. A monomorphic empty function is reliably inlined, so an
 * uninstrumented build pays approximately nothing.
 */
export const noopProbe: CoreProbe = {
  onApply: () => {},
};
