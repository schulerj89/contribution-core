/**
 * @contribution/dom — the browser adapter.
 *
 * Owns the contenteditable subtree. React mounts the host element once and
 * never re-renders it; everything inside is patched imperatively from here.
 * See docs/HOT-PATH.md.
 *
 * Milestone 1 ships contracts. Implementations land in Milestone 3.
 */

import type {
  BlockId,
  Block,
  ContributionDocument,
  FormatType,
  Operation,
  Position,
  Selection,
} from '@contribution/core';

// ---------------------------------------------------------------------------
// Input adapter
// ---------------------------------------------------------------------------

/**
 * Translates a browser input intent into a core Operation. Pure and
 * allocation-light: this runs inside the input task, before paint.
 *
 * Returns `null` for anything unhandled. The caller must then NOT
 * preventDefault, letting the browser apply its own behavior and resyncing
 * afterwards — silently dropping unrecognized input is how editors lose
 * characters.
 */
export interface InputAdapter {
  toOperation(event: InputEvent, selection: Selection, ids: IdSource): Operation | null;
  /** Keyboard shortcuts that map to operations (bold, italic, undo). */
  toCommand(event: KeyboardEvent): EditorCommand | null;
}

/**
 * Id minting lives here, outside core, so `apply()` stays deterministic
 * (see @contribution/core ids.ts).
 */
export interface IdSource {
  newBlockId(): BlockId;
}

export type EditorCommand =
  | { readonly kind: 'toggleMark'; readonly mark: 'bold' | 'italic' }
  | { readonly kind: 'undo' }
  | { readonly kind: 'redo' }
  | { readonly kind: 'setBlockType'; readonly blockType: 'paragraph' | 'heading'; readonly level?: 1 | 2 | 3 };

/**
 * IME composition state.
 *
 * During composition we stop calling preventDefault and let the browser own the
 * DOM, then reconcile the result into a single InsertText on compositionend.
 * The cost — loss of per-keystroke operation granularity and of our own latency
 * measurement — is accepted deliberately; see docs/TRADEOFFS.md §2.
 */
export type CompositionState = 'idle' | 'composing' | 'reconciling';

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

/**
 * Patches the DOM from a document diff.
 *
 * Must visit only blocks whose identity changed. Structural sharing in core
 * makes that an `===` check per block; a renderer that rebuilds untouched
 * blocks silently converts the design into an O(document) hot path.
 */
export interface DomRenderer {
  mount(host: HTMLElement, doc: ContributionDocument): void;
  patch(prev: ContributionDocument, next: ContributionDocument): void;
  /** Applied in the same task as the mutation — a late caret reads as lag. */
  restoreSelection(selection: Selection): void;
  readSelection(): Selection | null;
  unmount(): void;
}

/**
 * Per-platform renderer registry. Deliberately NOT part of the format contract
 * in core: semantics are shared across platforms, rendering is native.
 */
export interface BlockRenderer<TBlock extends Block = Block> {
  readonly type: FormatType;
  create(block: TBlock, doc: RendererContext): HTMLElement;
  update(block: TBlock, el: HTMLElement, doc: RendererContext): void;
}

export interface RendererContext {
  /** Upload progress is read here, never from the document. */
  mediaProgress(blockId: BlockId): number | undefined;
}

export interface RendererRegistry {
  register(renderer: BlockRenderer): void;
  get(type: FormatType): BlockRenderer | undefined;
}

// ---------------------------------------------------------------------------
// DOM ↔ model position mapping
// ---------------------------------------------------------------------------

/**
 * Maps between browser selection and core Positions.
 *
 * Grapheme-cluster awareness lives here (via Intl.Segmenter), never in the
 * model — core offsets are UTF-16 code units. This is the layer that stops the
 * caret from splitting an emoji. See docs/TRADEOFFS.md §7.
 */
export interface PositionMapper {
  toDom(position: Position): { node: Node; offset: number } | null;
  fromDom(node: Node, offset: number): Position | null;
  nextGraphemeBoundary(position: Position, direction: 1 | -1): Position | null;
}
