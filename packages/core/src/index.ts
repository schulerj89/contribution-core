/**
 * @contribution/core — platform-neutral contribution domain.
 *
 * Constraints this package holds to (enforced by tsconfig `lib` and by
 * scripts/check-boundaries.mjs):
 *
 *   - zero runtime dependencies
 *   - no DOM, no React, no fetch, no IndexedDB, no timers it does not own
 *   - no clock and no id generation: both arrive as arguments, so that
 *     `apply()` stays pure and operation replay stays deterministic
 *
 * Milestone 1 ships the contract surface. Implementations land in Milestone 2.
 */

export * from './ids.js';
export * from './document.js';
export * from './operations.js';
export * from './errors.js';
export * from './history.js';
export * from './formats.js';
export * from './policy.js';
export * from './intent.js';
export * from './subscriptions.js';
export * from './draft.js';
export * from './instrumentation.js';
