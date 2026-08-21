import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import type { ContributionEditor, EditorSnapshot } from '@contribution/dom';

/**
 * Subscribe a component to ONE derived slice of editor state.
 *
 * The whole point of Milestone 7. Previously every consumer took the entire
 * snapshot, so typing a character re-rendered the toolbar, the stats line and
 * the sync panel — none of which had changed. Now a component that cares about
 * marks hears nothing when only text changed.
 *
 * The caching that `useSyncExternalStore` requires lives in the editor
 * (`selectorStore`), not here: `getSnapshot` must return a referentially stable
 * value between changes or React loops forever, and that is too easy to get
 * wrong once per call site.
 */
export function useEditorSlice<T>(
  editor: ContributionEditor | null,
  select: (snapshot: EditorSnapshot) => T,
  fallback: T,
  equals?: (a: T, b: T) => boolean,
): T {
  const equalsRef = useRef(equals);
  equalsRef.current = equals;
  // Keyed on `editor` ALONE, deliberately. `select` and `equals` are inline
  // arrows at every call site, so a new identity each render; including them
  // would rebuild the store — and therefore resubscribe — on every render,
  // which is its own re-render loop. The selector is expected to be stable in
  // behaviour even though it is not stable in identity.
  const selectRef = useRef(select);
  selectRef.current = select;
  const store = useMemo(
    () => (editor ? editor.selectorStore((s) => selectRef.current(s), equalsRef.current) : null),
    [editor],
  );

  const subscribe = useCallback(
    (onChange: () => void) => (store ? store.subscribe(onChange) : () => {}),
    [store],
  );
  const getSnapshot = useCallback(() => (store ? store.getSnapshot() : fallback), [store, fallback]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Counts renders and publishes the count as a DOM attribute.
 *
 * Render accounting has to be OBSERVABLE, not inferred. "Does typing one
 * character cause React work?" is a question the prototype must answer with a
 * number, and a number a browser test can read is the only kind that survives
 * contact with a real input pipeline.
 */
export function useRenderCount(name: string): number {
  const count = useRef(0);
  count.current += 1;
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute(`data-renders-${name}`, String(count.current));
  }
  return count.current;
}
