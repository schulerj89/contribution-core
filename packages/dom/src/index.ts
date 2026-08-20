/**
 * @contribution/dom — the browser adapter.
 *
 * Owns the contenteditable subtree. React mounts the host element once and
 * never re-renders it; everything inside is patched imperatively from here.
 * See docs/HOT-PATH.md.
 *
 * Milestone 3 implements rendering, patching, position mapping, the input
 * adapter, and the editor controller. Latency instrumentation is Milestone 4 —
 * the `onInputStart`/`onInputEnd` hooks are the seam it attaches to.
 */

export * from './render.js';
export * from './patch.js';
export * from './position-map.js';
export * from './input-intent.js';
export * from './input-events.js';
export * from './scheduler.js';
export * from './editor.js';
