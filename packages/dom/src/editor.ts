/**
 * The editor controller — where the hot path actually lives.
 *
 * The synchronous input task is, in order and with nothing else in it:
 *
 *   preventDefault → intent → operations → apply → patch → restore selection
 *
 * Persistence, sync, recommendations, React, and metrics all run in the
 * post-paint scheduler. See docs/HOT-PATH.md; the ban list there is enforced by
 * a guard test, not by good intentions.
 */

import type {
  Block,
  ContributionDocument,
  Mark,
  Operation,
  Selection,
} from '@contribution/core';
import {
  apply,
  commitPending,
  emptyHistory,
  commonMarks,
  marksAtOffset,
  redo as redoHistory,
  recordOperation,
  undo as undoHistory,
  blockLength,
  blockText,
  isTextBlock,
} from '@contribution/core';
import type { HistoryState } from '@contribution/core';
import { mount, patch } from './patch.js';
import type { PatchStats } from './patch.js';
import { clampPosition, readSelection, writeSelection } from './position-map.js';
import { intentFromInputEvent, intentFromKeyboardEvent } from './input-events.js';
import { toOperations } from './input-intent.js';
import type { IdSource, InputIntent } from './input-intent.js';
import { createPostPaintScheduler } from './scheduler.js';
import type { PostPaintScheduler } from './scheduler.js';

export interface EditorSnapshot {
  readonly doc: ContributionDocument;
  readonly selection: Selection | null;
  readonly selectionMarks: readonly Mark[];
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

/**
 * Timings for one input task, all measured inside it.
 *
 * `taskMs` is the whole synchronous span — intent, apply, patch, selection
 * restore. It is deliberately reported alongside `applyMs` and `patchMs` so the
 * remainder is visible: if `taskMs` materially exceeds the two, the cost is in
 * something the cost model does not account for.
 *
 * None of these is input→paint. That is the probe's job (@contribution/perf).
 */
export interface InputTiming {
  readonly startedAt: number;
  readonly taskMs: number;
  readonly applyMs: number;
  readonly patchMs: number;
  /**
   * Caret derivation plus writing the DOM selection.
   *
   * Added in Milestone 8 because the benchmark found a large-paste input task
   * of 5.8ms whose `apply` and `patch` together accounted for 0.1ms of it. The
   * remaining 98% was unattributed, and an unattributed majority makes the
   * whole "our own work is not the problem" claim unfalsifiable.
   */
  readonly selectionMs: number;
  readonly stats: PatchStats;
}

export interface EditorHooks {
  /**
   * Called AFTER paint with the operations just applied. This is the seam
   * persistence, sync, and recommendations attach to — none of which the
   * editor imports.
   */
  onOperations?(ops: readonly Operation[], doc: ContributionDocument): void;
  /**
   * Synchronous, at the very start of the input task. The latency probe needs
   * `t0` from inside the task; anything later has already lost the number.
   * Must be allocation-free — the editor does not guard it.
   */
  onInputStart?(startedAt: number): void;
  /**
   * Synchronous, at the end of the input task.
   *
   * Its PRESENCE enables the timing calls. An uninstrumented editor performs no
   * extra `now()` reads at all, so instrumentation cannot quietly become part
   * of the cost of typing.
   */
  onInputEnd?(timing: InputTiming): void;
}

export interface EditorOptions {
  readonly host: HTMLElement;
  readonly initialDocument: ContributionDocument;
  readonly ids: IdSource;
  readonly hooks?: EditorHooks;
  readonly scheduler?: PostPaintScheduler;
  /** Injected so tests need no clock and history coalescing stays deterministic. */
  readonly now?: () => number;
}

export class ContributionEditor {
  private readonly host: HTMLElement;
  private readonly ids: IdSource;
  private readonly hooks: EditorHooks;
  private readonly scheduler: PostPaintScheduler;
  private readonly now: () => number;
  private readonly listeners = new Set<() => void>();

  private doc: ContributionDocument;
  private history: HistoryState = emptyHistory;
  private selection: Selection | null = null;
  private snapshot: EditorSnapshot;
  private composing = false;
  /** Set when we declined a beforeinput, so `input` knows to reconcile. */
  private pendingResync = false;
  /** Where composition began, in MODEL coordinates. See handleCompositionStart. */
  private compositionAnchor: Selection | null = null;
  private disposed = false;
  /** Set by `commit` when measuring; read back by `runOperations`. */
  private lastPatchMs = 0;
  private lastSelectionMs = 0;

  constructor(options: EditorOptions) {
    this.host = options.host;
    this.ids = options.ids;
    this.hooks = options.hooks ?? {};
    this.scheduler =
      options.scheduler ??
      createPostPaintScheduler({
        ...(options.host.ownerDocument.defaultView
          ? { view: options.host.ownerDocument.defaultView }
          : {}),
      });
    this.now = options.now ?? (() => performance.now());
    this.doc = options.initialDocument;

    this.host.setAttribute('contenteditable', 'true');
    this.host.setAttribute('role', 'textbox');
    this.host.setAttribute('aria-multiline', 'true');
    mount(this.host, this.doc);

    this.snapshot = this.buildSnapshot();

    // Non-passive: we call preventDefault on essentially every input.
    this.host.addEventListener('beforeinput', this.handleBeforeInput, { passive: false });
    this.host.addEventListener('input', this.handleInput);
    this.host.addEventListener('keydown', this.handleKeyDown);
    this.host.addEventListener('compositionstart', this.handleCompositionStart);
    this.host.addEventListener('compositionend', this.handleCompositionEnd);
    this.host.ownerDocument.addEventListener('selectionchange', this.handleSelectionChange);
  }

  // -------------------------------------------------------------------------
  // Public surface
  // -------------------------------------------------------------------------

  getSnapshot = (): EditorSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Subscribe to a DERIVED SLICE, notified only when that slice changes.
   *
   * This is what stops React re-rendering the whole chrome on every keystroke.
   * Typing a character bumps `doc` and `selection` but leaves `selectionMarks`
   * identical, so a toolbar subscribed to marks hears nothing.
   *
   * Lives here rather than in the React layer for two reasons: it is testable
   * without React, and the same shape adapts to Combine or StateFlow — the
   * cross-platform story does not survive putting it in a hook.
   *
   * `equals` defaults to `Object.is`. Slices that are objects or arrays need a
   * structural comparison, or every notification looks like a change and the
   * selector buys nothing.
   */
  subscribeTo = <T>(
    select: (snapshot: EditorSnapshot) => T,
    listener: (value: T) => void,
    equals: (a: T, b: T) => boolean = Object.is,
  ): (() => void) => {
    let previous = select(this.snapshot);
    return this.subscribe(() => {
      const next = select(this.snapshot);
      if (equals(previous, next)) return;
      previous = next;
      listener(next);
    });
  };

  /**
   * A cached view of one slice, in the shape `useSyncExternalStore` requires.
   *
   * `getSnapshot` MUST return a referentially stable value between changes —
   * recomputing a derived array on every call makes React loop forever. The
   * cache lives here so that requirement is satisfied by construction rather
   * than by every call site remembering to memoize.
   */
  selectorStore = <T>(
    select: (snapshot: EditorSnapshot) => T,
    equals: (a: T, b: T) => boolean = Object.is,
  ): { subscribe: (onChange: () => void) => () => void; getSnapshot: () => T } => {
    let cached = select(this.snapshot);
    return {
      subscribe: (onChange) =>
        this.subscribeTo(
          select,
          (value) => {
            cached = value;
            onChange();
          },
          equals,
        ),
      getSnapshot: () => cached,
    };
  };

  getDocument(): ContributionDocument {
    return this.doc;
  }

  /**
   * Swap in a document from outside — a recovered draft, or a server
   * reconciliation.
   *
   * History is RESET rather than preserved. Undo entries hold inverse
   * operations addressed to specific block ids in the previous document; after
   * a swap those ids may not exist, so undoing would either throw or corrupt.
   * Discarding is the honest option, and it matches the user's mental model:
   * the recovered draft is where the session starts.
   *
   * Goes through the same `patch` as an edit, so recovery cannot produce DOM
   * that a normal edit could not.
   */
  replaceDocument(next: ContributionDocument): void {
    const previous = this.doc;
    this.doc = next;
    this.history = emptyHistory;
    this.selection = null;

    patch(this.host, previous, next);
    this.snapshot = this.buildSnapshot();
    this.scheduler.schedule(() => this.notify());
  }

  /**
   * Runs document-level commands as operations.
   *
   * For things that are edits but not *input* — publishing clearing the draft,
   * say. Deliberately not `replaceDocument`, which swaps the document silently:
   * that is right for recovery, where the operations are already in the log,
   * and wrong for anything the user did, which must reach history, persistence
   * and sync like every other edit. A draft cleared silently comes back on the
   * next refresh.
   */
  applyOperations(ops: readonly Operation[]): void {
    if (ops.length === 0) return;
    this.runOperations(ops);
  }

  /** Applies operations as if the user had performed them. Used by the toolbar
   *  and by tests, so both exercise the same path as typing. */
  perform(intent: InputIntent): boolean {
    // Read the live selection rather than trusting the cached one. The cache is
    // only refreshed by `selectionchange`, which does not fire for programmatic
    // selection changes in every environment — and a command applied to a stale
    // range silently formats the wrong text.
    const selection = this.readSelectionNow() ?? this.selection ?? this.defaultSelection();
    if (!selection) return false;

    // Record the selection we are acting on. `this.selection` is otherwise only
    // refreshed by `selectionchange`, so after a toolbar command the editor
    // still believed it had no selection — and every slice derived from it
    // (notably `selectionMarks`) stayed frozen at its default. A toolbar
    // subscribed to marks would never light up.
    this.selection = selection;

    const ops = toOperations(this.doc, selection, intent, this.ids);
    if (!ops) return false;
    this.runOperations(ops);
    return true;
  }

  undo(): boolean {
    return this.historyStep(undoHistory);
  }

  redo(): boolean {
    return this.historyStep(redoHistory);
  }

  /**
   * Undo and redo, measured like any other input.
   *
   * They were previously unmeasured, because they arrive via `keydown` rather
   * than `beforeinput` and so never touched `runOperations`. Ctrl+Z is a
   * keystroke with the same latency budget as any other, and the benchmark
   * scenario named `undo-redo-burst` was quietly reporting the latency of the
   * typing that set it up.
   */
  private historyStep(
    step: (
      doc: ContributionDocument,
      history: HistoryState,
    ) => { doc: ContributionDocument; history: HistoryState; applied: readonly Operation[] } | null,
  ): boolean {
    const measure = this.hooks.onInputEnd;
    const started = this.now();

    const result = step(this.doc, this.history);
    const applyMs = measure ? this.now() - started : 0;

    // Started AFTER the null check, deliberately. Announcing an input that
    // produced no mutation would leave the latency probe waiting for a paint
    // that never comes, and add a phantom sample to the distribution.
    if (!result) return false;
    this.hooks.onInputStart?.(started);

    const previous = this.doc;
    const stats = this.commit(result.doc, result.history, result.applied, previous, measure !== undefined);

    if (measure) {
      measure({
        startedAt: started,
        taskMs: this.now() - started,
        applyMs,
        patchMs: this.lastPatchMs,
        selectionMs: this.lastSelectionMs,
        stats,
      });
    }
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.host.removeEventListener('beforeinput', this.handleBeforeInput);
    this.host.removeEventListener('input', this.handleInput);
    this.host.removeEventListener('keydown', this.handleKeyDown);
    this.host.removeEventListener('compositionstart', this.handleCompositionStart);
    this.host.removeEventListener('compositionend', this.handleCompositionEnd);
    this.host.ownerDocument.removeEventListener('selectionchange', this.handleSelectionChange);
    this.scheduler.dispose();
    this.listeners.clear();
  }

  // -------------------------------------------------------------------------
  // The hot path
  // -------------------------------------------------------------------------

  private handleBeforeInput = (event: Event): void => {
    if (this.composing) return; // the browser owns the DOM mid-composition
    const inputEvent = event as InputEvent;
    const intent = intentFromInputEvent(inputEvent);
    if (!intent) {
      // Unhandled: let the browser apply it, and reconcile on `input`.
      // iOS autocorrect arrives as `insertReplacementText` with NULL data, so
      // this branch is not exotic — it fires whenever a phone fixes a typo.
      this.pendingResync = true;
      return;
    }

    const selection = this.readSelectionNow() ?? this.defaultSelection();
    if (!selection) return;

    // Let the browser do it, and read the result back.
    //
    // Owning plain text insertion means restoring the caret ourselves on every
    // keystroke, and on iOS Safari that desyncs its editing state: one
    // `removeAllRanges()/addRange()` inside a prevented `beforeinput` and the
    // NEXT keystroke produces no `beforeinput` at all. Verified on a real
    // iPhone. The browser is also simply better at this — it handles the caret,
    // autocorrect and spacing natively.
    //
    // Only for edits that stay inside one block. Anything structural is still
    // ours, because a browser-authored block merge or split is DOM we cannot
    // invert. See docs/TRADEOFFS.md §2.
    if (this.canDelegate(intent, selection)) {
      this.pendingResync = true;
      return;
    }

    const ops = toOperations(this.doc, selection, intent, this.ids);
    if (!ops) return;

    // Only now do we take ownership. Preventing default before we know we can
    // handle the input is how an editor silently swallows characters.
    event.preventDefault();
    this.runOperations(ops);
  };

  private runOperations(ops: readonly Operation[]): void {
    const measure = this.hooks.onInputEnd;
    const started = this.now();
    this.hooks.onInputStart?.(started);

    const previous = this.doc;
    let next = previous;
    let history = this.history;

    // Ternaries rather than an `if` around the whole loop: duplicating the loop
    // would let the measured and unmeasured paths drift apart.
    const applyStart = measure ? this.now() : 0;
    for (const op of ops) {
      const result = apply(next, op);
      history = recordOperation(history, op, result.inverse, started);
      next = result.doc;
    }
    const applyMs = measure ? this.now() - applyStart : 0;

    const stats = this.commit(next, history, ops, previous, measure !== undefined);

    if (measure) {
      measure({
        startedAt: started,
        taskMs: this.now() - started,
        applyMs,
        patchMs: this.lastPatchMs,
        selectionMs: this.lastSelectionMs,
        stats,
      });
    }
  }

  /**
   * Applies operations to the model, leaving the DOM exactly as it is.
   *
   * For edits the browser performed. The operation log, undo history and every
   * post-paint consumer see these exactly like any other edit; only the
   * rendering step is skipped, because rendering already happened.
   */
  private commitModelOnly(ops: readonly Operation[]): void {
    const measure = this.hooks.onInputEnd;
    const started = this.now();
    this.hooks.onInputStart?.(started);

    let next = this.doc;
    let history = this.history;

    for (const op of ops) {
      const result = apply(next, op);
      history = recordOperation(history, op, result.inverse, started);
      next = result.doc;
    }
    const applyMs = measure ? this.now() - started : 0;

    this.doc = next;
    this.history = history;
    // Read back rather than derive: the browser decided where the caret went.
    this.selection = this.readSelectionNow() ?? this.selection;
    this.snapshot = this.buildSnapshot();

    if (measure) {
      // Instrumented like any other input, so typing does not silently vanish
      // from the benchmark now that the browser performs it. `patchMs` and
      // `selectionMs` are genuinely zero: the browser did both, and reporting
      // our zero next to their absence is the honest shape of this path.
      measure({
        startedAt: started,
        taskMs: this.now() - started,
        applyMs,
        patchMs: 0,
        selectionMs: 0,
        // Every block was skipped, because we rendered nothing: the browser
        // had already drawn the character before we were told about it.
        stats: {
          blocksSkipped: this.doc.blocks.length,
          blocksTextUpdated: 0,
          blocksRebuilt: 0,
          blocksCreated: 0,
          blocksRemoved: 0,
          blocksMoved: 0,
        },
      });
    }

    this.scheduler.schedule(() => {
      this.hooks.onOperations?.(ops, next);
      this.notify();
    });
  }

  private commit(
    next: ContributionDocument,
    history: HistoryState,
    applied: readonly Operation[],
    previous: ContributionDocument = this.doc,
    measure = false,
  ): PatchStats {
    this.doc = next;
    this.history = history;

    const patchStart = measure ? this.now() : 0;
    const stats = patch(this.host, previous, next);
    this.lastPatchMs = measure ? this.now() - patchStart : 0;

    const selectionStart = measure ? this.now() : 0;

    // Same task as the mutation: a caret that lands a frame late reads as lag
    // even when the glyph did not.
    const caret = this.caretAfter(applied, next);
    if (caret) {
      this.selection = caret;
      writeSelection(this.host, caret.anchor, caret.focus);
    }

    this.lastSelectionMs = measure ? this.now() - selectionStart : 0;

    this.snapshot = this.buildSnapshot();

    // Everything below this line is deferred. Nothing here may touch the DOM.
    this.scheduler.schedule(() => {
      this.hooks.onOperations?.(applied, next);
      this.notify();
    });

    return stats;
  }

  /**
   * Where the caret should land after an operation sequence.
   *
   * Derived from the operations rather than read back from the DOM: reading
   * would force a layout flush inside the input task, which is exactly the kind
   * of hidden cost the hot path exists to avoid.
   */
  private caretAfter(
    ops: readonly Operation[],
    doc: ContributionDocument,
  ): Selection | null {
    for (let i = ops.length - 1; i >= 0; i -= 1) {
      const op = ops[i] as Operation;
      switch (op.type) {
        case 'InsertText':
          return collapsedAt(op.blockId, op.offset + op.text.length);
        case 'DeleteText':
          return collapsedAt(op.blockId, op.offset);
        case 'SplitBlock':
          return collapsedAt(op.newBlockId, 0);
        case 'MergeBlock': {
          const target = doc.blocks.find((block) => block.id === op.intoBlockId);
          // The join point is where the absorbed text now begins; without the
          // pre-merge length we would land at the end instead.
          return target && isTextBlock(target)
            ? collapsedAt(op.intoBlockId, blockLength(target))
            : null;
        }
        default:
          continue;
      }
    }
    // Mark-only changes leave the selection where it was, but the document
    // underneath may have shifted.
    if (!this.selection) return null;
    const anchor = clampPosition(doc, this.selection.anchor);
    const focus = clampPosition(doc, this.selection.focus);
    return anchor && focus ? { anchor, focus } : null;
  }

  // -------------------------------------------------------------------------
  // Events outside the hot path
  // -------------------------------------------------------------------------

  private handleKeyDown = (event: Event): void => {
    const keyboardEvent = event as KeyboardEvent;
    const command = intentFromKeyboardEvent(keyboardEvent);
    if (!command) return;
    event.preventDefault();
    if (command === 'undo') this.undo();
    else if (command === 'redo') this.redo();
    else this.perform(command);
  };

  private handleSelectionChange = (): void => {
    if (this.composing) return;
    const selection = this.readSelectionNow();
    if (!selection) return;

    // A selection move closes the pending undo entry, so undo steps follow the
    // user's editing rhythm rather than merging edits made minutes apart in
    // different places.
    const movedBlock = this.selection?.focus.blockId !== selection.focus.blockId;
    this.selection = selection;
    if (movedBlock) this.history = commitPending(this.history);

    this.snapshot = this.buildSnapshot();
    this.scheduler.schedule(() => this.notify());
  };

  /**
   * Reconcile after an input we deliberately did not take.
   *
   * `intentFromInputEvent` returns null for anything we cannot model, and the
   * contract there is explicit: do NOT preventDefault, let the browser apply
   * it, resync afterwards. The resync half was never implemented, so the model
   * silently diverged from the DOM and the NEXT keystroke patched the browser's
   * work away — which on iOS is every autocorrection, because
   * `insertReplacementText` carries null data and is therefore always declined.
   */
  /**
   * Whether the browser can be trusted with this edit.
   *
   * Deliberately narrow: a collapsed selection, inside a text block, doing
   * something that cannot change the block structure. Backspace at offset 0
   * merges two blocks and is therefore ours; backspace anywhere else is just
   * text and is the browser's.
   */
  private canDelegate(intent: InputIntent, selection: Selection): boolean {
    const collapsed =
      selection.anchor.blockId === selection.focus.blockId &&
      selection.anchor.offset === selection.focus.offset;
    if (!collapsed) return false;

    const block = this.doc.blocks.find((candidate) => candidate.id === selection.focus.blockId);
    if (!block || !isTextBlock(block)) return false;

    switch (intent.kind) {
      case 'insertText':
        return true;
      case 'deleteBackward':
        // At offset 0 this is a MergeBlock, which is structural.
        return selection.focus.offset > 0;
      case 'deleteForward':
        return selection.focus.offset < blockText(block).length;
      default:
        return false;
    }
  }

  private handleInput = (): void => {
    if (!this.pendingResync) return;
    this.pendingResync = false;
    if (this.composing) return; // compositionend does its own reconciliation
    this.reconcileFromDom();
  };

  /**
   * Bring the model in line with a DOM the browser edited.
   *
   * Text-level only, which covers everything that reaches this path in
   * practice: autocorrect, dictation and spelling replacement all rewrite text
   * inside one block. A structural change is not something we can invert, so it
   * falls back to re-rendering from the model — losing the browser's edit, but
   * never leaving the two disagreeing.
   */
  private reconcileFromDom(): void {
    const ops: Operation[] = [];

    for (const block of this.doc.blocks) {
      if (!isTextBlock(block)) continue;
      const element = this.host.querySelector(`[data-block-id="${block.id}"]`);
      if (!element) {
        // The browser added or removed a block. Out of scope to invert.
        mount(this.host, this.doc);
        return;
      }

      const domText = element.textContent ?? '';
      const modelText = blockText(block);
      if (domText === modelText) continue;

      // Narrow to what actually changed, so an autocorrected word produces one
      // small replacement rather than rewriting the paragraph — which would
      // discard every mark in it.
      let prefix = 0;
      const max = Math.min(domText.length, modelText.length);
      while (prefix < max && domText[prefix] === modelText[prefix]) prefix += 1;

      let suffix = 0;
      while (
        suffix < max - prefix &&
        domText[domText.length - 1 - suffix] === modelText[modelText.length - 1 - suffix]
      ) {
        suffix += 1;
      }

      const removed = modelText.length - prefix - suffix;
      const inserted = domText.slice(prefix, domText.length - suffix);

      if (removed > 0) ops.push({ type: 'DeleteText', blockId: block.id, offset: prefix, length: removed });
      if (inserted) ops.push({ type: 'InsertText', blockId: block.id, offset: prefix, text: inserted });
    }

    if (ops.length === 0) return;

    // Model only. The DOM already shows the result and the caret is already in
    // the right place — the browser put both there. Re-patching would rewrite
    // the nodes the browser is editing, and restoring the selection is the very
    // thing that breaks iOS. Everything downstream (history, persistence, sync,
    // subscribers) still runs, because those read the model, not the DOM.
    this.commitModelOnly(ops);
  }

  private handleCompositionStart = (): void => {
    // Hand the DOM back to the browser: IME needs to mutate it mid-word.
    // We lose per-keystroke operation granularity until compositionend, which
    // is the accepted cost in docs/TRADEOFFS.md §2.
    this.composing = true;

    // Captured HERE, before the browser writes anything. By `compositionend`
    // the DOM contains the composed text and the caret sits after it, so a
    // selection read then is an offset into a document we do not have — it
    // counts characters the model has never seen.
    this.compositionAnchor = this.readSelectionNow();
  };

  private handleCompositionEnd = (event: Event): void => {
    this.composing = false;
    const data = (event as CompositionEvent).data;
    const anchor = this.compositionAnchor ?? this.defaultSelection();
    this.compositionAnchor = null;

    // The browser has already written the composed text into the DOM. Reset the
    // DOM from our model, then apply the composition as one operation, so the
    // model stays the single source of truth.
    mount(this.host, this.doc);
    if (anchor) {
      this.selection = anchor;
      writeSelection(this.host, anchor.anchor, anchor.focus);
    }

    if (data && anchor) {
      const ops = toOperations(this.doc, anchor, { kind: 'insertText', text: data }, this.ids);
      if (ops) this.runOperations(ops);
    }
  };

  // -------------------------------------------------------------------------

  private readSelectionNow(): Selection | null {
    const read = readSelection(this.host);
    return read ? { anchor: read.anchor, focus: read.focus } : null;
  }

  private defaultSelection(): Selection | null {
    const first = this.doc.blocks[0];
    if (!first) return null;
    return collapsedAt(first.id, 0);
  }

  private buildSnapshot(): EditorSnapshot {
    const selection = this.selection;
    const block = selection
      ? this.doc.blocks.find((candidate) => candidate.id === selection.focus.blockId)
      : undefined;

    return {
      doc: this.doc,
      selection,
      // For a non-collapsed selection, the marks common to the WHOLE range.
      // Reading the focus point alone left the Bold button dark while bold
      // text was selected, whenever the selection ran right-to-left.
      selectionMarks: this.marksForSelection(block, selection),
      canUndo: this.history.pending !== null || this.history.undoStack.length > 0,
      canRedo: this.history.redoStack.length > 0,
    };
  }

  /** Marks the toolbar should reflect for the current selection. */
  private marksForSelection(block: Block | undefined, selection: Selection | null): readonly Mark[] {
    if (!block || !isTextBlock(block) || !selection) return [];
    const length = blockLength(block);
    const focus = Math.min(selection.focus.offset, length);

    // A selection spanning blocks is not handled here: the toolbar reflects the
    // focus block, which is where the caret is and where typing would land.
    if (selection.anchor.blockId !== selection.focus.blockId) {
      return marksAtOffset(block.spans, focus);
    }

    const anchor = Math.min(selection.anchor.offset, length);
    return commonMarks(block.spans, Math.min(anchor, focus), Math.max(anchor, focus));
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

/** Marks compare by type and href — a fresh array with the same marks is not a
 *  change, and treating it as one defeats the whole point of a selector. */
export function marksEqual(a: readonly Mark[], b: readonly Mark[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((mark, index) => {
    const other = b[index];
    if (!other || mark.type !== other.type) return false;
    return mark.type !== 'link' || (other.type === 'link' && mark.href === other.href);
  });
}

function collapsedAt(blockId: Selection['anchor']['blockId'], offset: number): Selection {
  const position = { blockId, offset };
  return { anchor: position, focus: position };
}
