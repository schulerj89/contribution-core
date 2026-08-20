/**
 * The bridge between core and any UI framework.
 *
 * Shaped to satisfy React's `useSyncExternalStore` without core knowing React
 * exists: `subscribe(cb) => unsubscribe` plus `getSnapshot()`. The same shape
 * is trivially adaptable to Combine or StateFlow.
 *
 * Selector-based on purpose. Typing a character bumps `version` but does not
 * change `selectionMarks`, so a toolbar subscribed to marks must not re-render.
 * Making that true — and proving it with a render counter — is a stated goal
 * (docs/ARCHITECTURE.md §3).
 */

import type { ContributionDocument, Mark, Selection } from './document.js';
import type { Operation } from './operations.js';

export interface EditorSnapshot {
  readonly doc: ContributionDocument;
  readonly selection: Selection | null;
  /** Marks that would apply to text typed at the current selection. */
  readonly selectionMarks: readonly Mark[];
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

export type Unsubscribe = () => void;

export interface Selector<T> {
  /** Derive the slice. Must be pure and cheap — it runs on every notification. */
  select(snapshot: EditorSnapshot): T;
  /** Defaults to Object.is. Provide when the slice is structural. */
  equals?(a: T, b: T): boolean;
}

export interface EditorStore {
  getSnapshot(): EditorSnapshot;
  /**
   * Notifications are coalesced to at most one per frame and delivered AFTER
   * paint, never inside the input task. See docs/HOT-PATH.md.
   */
  subscribe(listener: () => void): Unsubscribe;
  subscribeTo<T>(selector: Selector<T>, listener: (value: T) => void): Unsubscribe;
}

/**
 * Emitted after each applied operation, off the hot path. This is the seam that
 * persistence, sync, and recommendations attach to — none of them are imported
 * by core.
 */
export interface OperationAppliedEvent {
  readonly op: Operation;
  readonly inverse: Operation;
  readonly doc: ContributionDocument;
  readonly origin: 'local' | 'remote' | 'undo' | 'redo' | 'replay';
}

export type OperationListener = (event: OperationAppliedEvent) => void;
