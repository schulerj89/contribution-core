/**
 * @contribution/react — React bindings for the contribution editor.
 *
 * The package exists to make one thing easy to get right: **React owns the
 * application UI and does not own the typing loop.** Every hook here is shaped
 * by that. `useEditorSlice` is the important one — it is what stops a keystroke
 * re-rendering a toolbar that did not change.
 *
 * React is a PEER dependency. Nothing below this package imports it, so the
 * editor, the document model and every adapter stay usable without React and
 * testable without a renderer.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ContributionEditor, createPostPaintScheduler } from '@contribution/dom';
import type { EditorHooks, EditorSnapshot, InputIntent } from '@contribution/dom';
import { asBlockId, asDocumentId, createDocument, createParagraph } from '@contribution/core';
import type { BlockId, ContributionDocument } from '@contribution/core';

/**
 * Subscribe a component to ONE derived slice of editor state.
 *
 * A component that reads the whole snapshot re-renders on every keystroke,
 * because the document changed — even if the thing it actually displays did
 * not. Subscribing to a slice means a toolbar that cares about marks hears
 * nothing when only text changed.
 *
 * The caching `useSyncExternalStore` requires lives in the editor
 * (`selectorStore`), not here: `getSnapshot` must return a referentially stable
 * value between changes or React re-renders forever, and that is too easy to
 * get wrong once per call site.
 *
 * @param equals - Structural comparison for slices that are objects or arrays.
 *   Without it every notification looks like a change and the selector buys
 *   nothing. Defaults to `Object.is`.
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
 * character cause React work?" is a question that deserves a number, and a
 * number a browser test can read is the only kind that survives contact with a
 * real input pipeline:
 *
 * ```ts
 * const before = Number(await page.getAttribute('html', 'data-renders-toolbar'));
 * await page.keyboard.type('twenty characters ok');
 * expect(Number(await page.getAttribute('html', 'data-renders-toolbar')) - before).toBe(0);
 * ```
 *
 * Assert the other direction too. A component subscribed to nothing passes the
 * test above perfectly.
 */
export function useRenderCount(name: string): number {
  const count = useRef(0);
  count.current += 1;
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute(`data-renders-${name}`, String(count.current));
  }
  return count.current;
}

export interface UseEditorOptions {
  /** Defaults to a single empty paragraph. */
  readonly initialDocument?: ContributionDocument;
  /** Attach persistence, sync, recommendations. Runs AFTER paint. */
  readonly hooks?: EditorHooks;
  /** Supply your own ids if they must be globally unique or server-minted. */
  readonly newBlockId?: () => BlockId;
}

/**
 * Creates an editor bound to a host element, and disposes it on unmount.
 *
 * Returns a ref to attach to the host and the editor instance, which is `null`
 * on the first render because the host does not exist until React has committed
 * it. Every consumer therefore has to handle `null`, which is deliberate: the
 * alternative is a hook that pretends the editor exists before the DOM does.
 *
 * ```tsx
 * const { hostRef, editor } = useEditor();
 * return <div ref={hostRef} contentEditable suppressContentEditableWarning />;
 * ```
 *
 * The host's children belong to the editor. Rendering React children into it
 * makes two renderers fight over the same nodes, which shows up as caret jumps
 * and dropped characters.
 */
export function useEditor(options: UseEditorOptions = {}): {
  hostRef: React.RefObject<HTMLElement | null>;
  editor: ContributionEditor | null;
} {
  const hostRef = useRef<HTMLElement | null>(null);
  const [editor, setEditor] = useState<ContributionEditor | null>(null);

  // Read through refs so changing a hook or an id source does not tear down and
  // rebuild the editor — which would discard the document and the undo stack.
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let sequence = 0;
    const current = optionsRef.current;
    const instance = new ContributionEditor({
      host,
      initialDocument:
        current.initialDocument ??
        createDocument(asDocumentId('draft'), [createParagraph(asBlockId('b0'), '')]),
      // Ids are minted by the CALLER, never inside core, so that applying an
      // operation stays pure and replay stays deterministic.
      ids: { newBlockId: current.newBlockId ?? (() => asBlockId(`b${(sequence += 1)}`)) },
      scheduler: createPostPaintScheduler(),
      ...(current.hooks ? { hooks: current.hooks } : {}),
    });

    setEditor(instance);
    return () => {
      // State, not just a ref: a disposed editor left in state would be handed
      // to children that then subscribe to a dead store.
      setEditor(null);
      instance.dispose();
    };
  }, []);

  return { hostRef, editor };
}

/**
 * A stable callback that performs an editor command.
 *
 * Exists mostly to carry the `onMouseDown` warning somewhere a consumer will
 * see it: a toolbar button that does not `preventDefault()` on mousedown steals
 * focus from the editor, and the command then runs against a selection the user
 * no longer has.
 *
 * ```tsx
 * const bold = useEditorCommand(editor, { kind: 'toggleMark', markType: 'bold' });
 * <button onMouseDown={(e) => e.preventDefault()} onClick={bold}>Bold</button>
 * ```
 */
export function useEditorCommand(
  editor: ContributionEditor | null,
  intent: InputIntent,
): () => void {
  const intentRef = useRef(intent);
  intentRef.current = intent;
  return useCallback(() => {
    editor?.perform(intentRef.current);
  }, [editor]);
}

export type { ContributionEditor, EditorSnapshot } from '@contribution/dom';
