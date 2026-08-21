/**
 * @contribution/core — platform-neutral contribution domain.
 *
 * Constraints this package holds to (enforced by tsconfig `lib`, by ESLint, and
 * by scripts/check-boundaries.mjs):
 *
 *   - zero runtime dependencies
 *   - no DOM, no React, no fetch, no IndexedDB, no timers it does not own
 *   - no clock and no id generation: both arrive as arguments, so that
 *     `apply()` stays pure and operation replay stays deterministic
 *
 * Milestone 2 implements the document model, operations, history, and
 * serialization. Policy validation, intent derivation, and the sync/media state
 * machines still ship as contracts only.
 */

export * from './ids.js';
export * from './document.js';
export * from './operations.js';
export * from './errors.js';
export * from './spans.js';
export * from './blocks.js';
export * from './apply.js';
export * from './factory.js';
export * from './serialize.js';
export * from './history.js';
export * from './formats.js';
export * from './policy.js';
export * from './intent.js';
export * from './intent-derive.js';
export * from './policy-validate.js';
export * from './subscriptions.js';
export * from './draft.js';
export * from './sync-machine.js';
