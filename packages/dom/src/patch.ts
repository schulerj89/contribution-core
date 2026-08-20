/**
 * Incremental DOM patch.
 *
 * The load-bearing optimization is one line: if `prev.blocks[i] ===
 * next.blocks[i]`, skip the block entirely. Structural sharing in core makes
 * that reference check meaningful — untouched blocks keep their identity across
 * an edit — which is what turns "patch the document" into "patch one block".
 *
 * A renderer that rebuilt untouched blocks would quietly convert the whole
 * design into an O(document) hot path while still looking correct.
 *
 * Correctness is guaranteed by a property test (patch.test.ts P1): the result
 * must always be structurally identical to a full render of `next`.
 */

import type { Block, ContributionDocument } from '@contribution/core';
import { isTextBlock } from '@contribution/core';
import { BLOCK_ID_ATTR, blockTagName, fillBlock, renderBlock, sameShape } from './render.js';

/** What a patch actually did. Surfaced so tests and the HUD can assert that
 *  typing one character touches one block. */
export interface PatchStats {
  blocksSkipped: number;
  blocksTextUpdated: number;
  blocksRebuilt: number;
  blocksCreated: number;
  blocksRemoved: number;
  blocksMoved: number;
}

const emptyStats = (): PatchStats => ({
  blocksSkipped: 0,
  blocksTextUpdated: 0,
  blocksRebuilt: 0,
  blocksCreated: 0,
  blocksRemoved: 0,
  blocksMoved: 0,
});

export function mount(host: HTMLElement, doc: ContributionDocument): void {
  host.textContent = '';
  const ownerDocument = host.ownerDocument;
  for (const block of doc.blocks) host.appendChild(renderBlock(ownerDocument, block));
}

export function patch(
  host: HTMLElement,
  prev: ContributionDocument,
  next: ContributionDocument,
): PatchStats {
  const stats = emptyStats();
  const ownerDocument = host.ownerDocument;

  // Whole-document identity: an operation that changed nothing (see core's
  // no-op semantics) must not touch the DOM at all.
  if (prev.blocks === next.blocks) {
    stats.blocksSkipped = next.blocks.length;
    return stats;
  }

  const prevByIdIndex = new Map<string, number>();
  prev.blocks.forEach((block, index) => prevByIdIndex.set(block.id, index));

  const existing = new Map<string, HTMLElement>();
  for (const child of Array.from(host.children)) {
    const id = child.getAttribute(BLOCK_ID_ATTR);
    if (id !== null) existing.set(id, child as HTMLElement);
  }

  const desired: HTMLElement[] = [];

  for (const block of next.blocks) {
    const previousIndex = prevByIdIndex.get(block.id);
    const element = existing.get(block.id);

    if (element === undefined || previousIndex === undefined) {
      desired.push(renderBlock(ownerDocument, block));
      stats.blocksCreated += 1;
      continue;
    }

    const previousBlock = prev.blocks[previousIndex] as Block;

    if (previousBlock === block) {
      // The whole point. Reference-equal means nothing inside changed.
      desired.push(element);
      stats.blocksSkipped += 1;
      continue;
    }

    if (element.tagName !== blockTagName(block)) {
      // A tag change (paragraph → heading) cannot be done in place.
      desired.push(renderBlock(ownerDocument, block));
      stats.blocksRebuilt += 1;
      continue;
    }

    if (sameShape(previousBlock, block) && isTextBlock(block)) {
      updateTextInPlace(element, block);
      desired.push(element);
      stats.blocksTextUpdated += 1;
      continue;
    }

    fillBlock(ownerDocument, element, block);
    desired.push(element);
    stats.blocksRebuilt += 1;
  }

  reconcileChildren(host, desired, stats);
  return stats;
}

/**
 * Update text nodes without touching element structure.
 *
 * The common case for typing. Preserving the existing text node matters beyond
 * allocation: replacing the node the caret lives in invalidates the browser's
 * selection, and some IMEs abort composition outright.
 *
 * Safe only when `sameShape` holds — same span count, same marks, same order.
 */
function updateTextInPlace(element: HTMLElement, block: Block): void {
  if (!isTextBlock(block)) return;
  const textNodes = collectTextNodes(element);
  block.spans.forEach((span, index) => {
    const node = textNodes[index];
    // Assigning an identical string still notifies MutationObservers, so skip
    // the spans that did not change.
    if (node && node.data !== span.text) node.data = span.text;
  });
}

function collectTextNodes(element: HTMLElement): Text[] {
  const out: Text[] = [];
  const walk = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) out.push(child as Text);
      else walk(child);
    }
  };
  walk(element);
  return out;
}

/**
 * Bring `host`'s children into `desired` order with the fewest moves.
 *
 * Walks backwards inserting before the previously-placed node, so an element
 * already in the right place is never touched — `insertBefore` on a node that
 * is already there still counts as a DOM mutation and would break P2.
 */
function reconcileChildren(host: HTMLElement, desired: HTMLElement[], stats: PatchStats): void {
  const desiredSet = new Set<HTMLElement>(desired);
  for (const child of Array.from(host.children)) {
    if (!desiredSet.has(child as HTMLElement)) {
      host.removeChild(child);
      stats.blocksRemoved += 1;
    }
  }

  let anchor: HTMLElement | null = null;
  for (let i = desired.length - 1; i >= 0; i -= 1) {
    const element = desired[i] as HTMLElement;
    if (element.parentNode !== host || element.nextSibling !== anchor) {
      host.insertBefore(element, anchor);
      if (element.parentNode === host) stats.blocksMoved += 1;
    }
    anchor = element;
  }
  // Creations are already counted; do not double-count their insertion.
  stats.blocksMoved = Math.max(0, stats.blocksMoved - stats.blocksCreated);
}
