/**
 * DOM selection ↔ core Position.
 *
 * Core offsets are block-local UTF-16 code units. The browser gives us
 * (node, offset) pairs against whatever tree the renderer happened to build.
 * This module is the only place that knows how to convert, and the only place
 * that knows `<br>` placeholders contribute nothing to an offset.
 */

import type { ContributionDocument, Position } from '@contribution/core';
import { asBlockId, blockLength } from '@contribution/core';
import { BLOCK_ID_ATTR } from './render.js';

export interface DomPoint {
  readonly node: Node;
  readonly offset: number;
}

const TEXT_NODE = 3;

function blockElementFor(host: HTMLElement, blockId: string): HTMLElement | null {
  for (const child of Array.from(host.children)) {
    if (child.getAttribute(BLOCK_ID_ATTR) === blockId) return child as HTMLElement;
  }
  return null;
}

function textNodesOf(element: HTMLElement): Text[] {
  const out: Text[] = [];
  const walk = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === TEXT_NODE) out.push(child as Text);
      else walk(child);
    }
  };
  walk(element);
  return out;
}

/**
 * Model → DOM.
 *
 * At a text-node boundary this resolves to the END of the preceding node,
 * matching core's rule that boundary offsets resolve left. Landing at the start
 * of the following node instead would make the caret inherit the wrong marks
 * on the next keystroke.
 */
export function toDom(host: HTMLElement, position: Position): DomPoint | null {
  const element = blockElementFor(host, position.blockId);
  if (!element) return null;

  const texts = textNodesOf(element);
  // An empty block renders as <br>: there is no text node, so the only valid
  // position is the element itself.
  if (texts.length === 0) return { node: element, offset: 0 };

  let consumed = 0;
  for (const text of texts) {
    if (position.offset <= consumed + text.data.length) {
      return { node: text, offset: position.offset - consumed };
    }
    consumed += text.data.length;
  }

  const last = texts[texts.length - 1] as Text;
  return { node: last, offset: last.data.length };
}

/** DOM → model. Returns null for a point outside any block. */
export function fromDom(host: HTMLElement, node: Node, offset: number): Position | null {
  const element = enclosingBlock(host, node);
  if (!element) return null;

  const blockId = element.getAttribute(BLOCK_ID_ATTR);
  if (blockId === null) return null;

  const texts = textNodesOf(element);

  if (node.nodeType === TEXT_NODE) {
    let consumed = 0;
    for (const text of texts) {
      if (text === node) {
        return { blockId: asBlockId(blockId), offset: consumed + clamp(offset, text.data.length) };
      }
      consumed += text.data.length;
    }
    return { blockId: asBlockId(blockId), offset: consumed };
  }

  // An element-relative point: `offset` is a CHILD INDEX, not a character
  // offset. Sum the text length of every child before it.
  const container = node as HTMLElement;
  let consumed = 0;
  const children = Array.from(container.childNodes).slice(0, offset);
  for (const child of children) {
    consumed += textLengthOf(child);
  }

  if (container !== element) {
    // The point is inside a mark wrapper; add everything before that wrapper.
    let before = 0;
    for (const text of texts) {
      if (container.contains(text)) break;
      before += text.data.length;
    }
    consumed += before;
  }

  return { blockId: asBlockId(blockId), offset: consumed };
}

function enclosingBlock(host: HTMLElement, node: Node): HTMLElement | null {
  let current: Node | null = node;
  while (current && current !== host) {
    if (
      current.nodeType === 1 &&
      (current as HTMLElement).getAttribute(BLOCK_ID_ATTR) !== null &&
      (current as HTMLElement).parentNode === host
    ) {
      return current as HTMLElement;
    }
    current = current.parentNode;
  }
  return null;
}

function textLengthOf(node: Node): number {
  if (node.nodeType === TEXT_NODE) return (node as Text).data.length;
  let total = 0;
  for (const child of Array.from(node.childNodes)) total += textLengthOf(child);
  return total;
}

const clamp = (value: number, max: number): number => Math.max(0, Math.min(value, max));

/**
 * Read the browser selection as model positions.
 * Returns null when the selection is absent or outside the editable host.
 */
export function readSelection(host: HTMLElement): { anchor: Position; focus: Position } | null {
  const selection = host.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.anchorNode || !selection.focusNode) {
    return null;
  }
  const anchor = fromDom(host, selection.anchorNode, selection.anchorOffset);
  const focus = fromDom(host, selection.focusNode, selection.focusOffset);
  if (!anchor || !focus) return null;
  return { anchor, focus };
}

/**
 * Write model positions back to the browser.
 *
 * Must run in the SAME task as the mutation — a caret that lands one frame
 * late reads as lag even when the glyph did not (docs/HOT-PATH.md).
 */
export function writeSelection(
  host: HTMLElement,
  anchor: Position,
  focus: Position,
): boolean {
  const selection = host.ownerDocument.getSelection();
  if (!selection) return false;

  const anchorPoint = toDom(host, anchor);
  const focusPoint = toDom(host, focus);
  if (!anchorPoint || !focusPoint) return false;

  selection.setBaseAndExtent(
    anchorPoint.node,
    anchorPoint.offset,
    focusPoint.node,
    focusPoint.offset,
  );
  return true;
}

/** Clamps a position to a document that may have shrunk under it. */
export function clampPosition(doc: ContributionDocument, position: Position): Position | null {
  const block = doc.blocks.find((candidate) => candidate.id === position.blockId);
  if (!block) return null;
  return { blockId: position.blockId, offset: clamp(position.offset, blockLength(block)) };
}
