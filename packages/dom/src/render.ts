/**
 * Document → DOM.
 *
 * This module is the ORACLE for the patcher: `patch` must always produce DOM
 * structurally identical to a full `renderBlock` of the same document. Keeping
 * a dumb, obviously-correct full renderer around is what makes it safe to write
 * a clever incremental one (see patch.ts and its property test).
 */

import type { Block, Mark, Span, TextBlock } from '@contribution/core';
import { isTextBlock } from '@contribution/core';

/** Marks the block element carries its block id in, for DOM → model lookup. */
export const BLOCK_ID_ATTR = 'data-block-id';

/**
 * Mark nesting order, outermost first.
 *
 * Fixed and total so the same span always produces byte-identical DOM.
 * Without a canonical order, `bold+italic` could render as either
 * `<strong><em>` or `<em><strong>`, and the patcher's structural comparison
 * would see spurious differences.
 */
const MARK_ELEMENTS: { type: Mark['type']; tag: string }[] = [
  { type: 'bold', tag: 'strong' },
  { type: 'italic', tag: 'em' },
  { type: 'link', tag: 'a' },
];

export function blockTagName(block: Block): string {
  switch (block.type) {
    case 'paragraph':
      return 'P';
    case 'heading':
      return `H${block.level}`;
    case 'media':
      return 'FIGURE';
    case 'poll':
      return 'SECTION';
  }
}

/** Creates the block element and fills it. */
export function renderBlock(doc: Document, block: Block): HTMLElement {
  const element = doc.createElement(blockTagName(block));
  element.setAttribute(BLOCK_ID_ATTR, block.id);
  if (!isTextBlock(block)) {
    // Media is atomic: the browser must not let the caret inside it.
    element.setAttribute('contenteditable', 'false');
  }
  fillBlock(doc, element, block);
  return element;
}

/** Replaces a block element's children. Assumes the element already matches
 *  the block's tag and id. */
export function fillBlock(doc: Document, element: HTMLElement, block: Block): void {
  element.textContent = '';
  if (isTextBlock(block)) {
    for (const child of renderSpans(doc, block.spans)) element.appendChild(child);
  } else {
    element.appendChild(block.type === 'poll' ? renderPoll(doc, block) : renderMedia(doc, block));
  }
}

export function renderSpans(doc: Document, spans: readonly Span[]): Node[] {
  // An empty block needs a <br> to have height and be focusable in
  // contenteditable. It contributes zero characters to every offset
  // calculation — position-map.ts treats it as absent.
  if (spans.length === 0) return [doc.createElement('br')];
  return spans.map((span) => renderSpan(doc, span));
}

export function renderSpan(doc: Document, span: Span): Node {
  const text = doc.createTextNode(span.text);
  let node: Node = text;

  // Innermost first, so the outermost wrapper ends up first in MARK_ELEMENTS
  // order once the loop unwinds.
  for (let i = MARK_ELEMENTS.length - 1; i >= 0; i -= 1) {
    const descriptor = MARK_ELEMENTS[i] as { type: Mark['type']; tag: string };
    const mark = span.marks.find((candidate) => candidate.type === descriptor.type);
    if (!mark) continue;
    const wrapper = doc.createElement(descriptor.tag);
    if (mark.type === 'link') {
      wrapper.setAttribute('href', mark.href);
      // Untrusted content: never let a link open a window with a live
      // `opener` reference back to the composer.
      wrapper.setAttribute('rel', 'noopener noreferrer');
    }
    wrapper.appendChild(node);
    node = wrapper;
  }
  return node;
}

function renderPoll(doc: Document, block: Extract<Block, { type: 'poll' }>): HTMLElement {
  const wrapper = doc.createElement('div');
  wrapper.className = 'poll';

  const question = doc.createElement('div');
  question.className = 'poll__question';
  question.textContent = block.question;
  wrapper.appendChild(question);

  const list = doc.createElement('ul');
  list.className = 'poll__options';
  for (const option of block.options) {
    const item = doc.createElement('li');
    item.textContent = option;
    list.appendChild(item);
  }
  wrapper.appendChild(list);
  return wrapper;
}

function renderMedia(doc: Document, block: Extract<Block, { type: 'media' }>): HTMLElement {
  const img = doc.createElement('img');
  img.setAttribute('data-media-id', block.mediaId);
  img.setAttribute('alt', block.alt ?? '');
  return img;
}

/**
 * Whether two blocks render to the same element SHAPE — same tag, same span
 * structure, same marks — differing at most in text content.
 *
 * This is the test for the in-place text fast path in patch.ts. Typing a
 * character is overwhelmingly this case, and taking it avoids tearing down and
 * rebuilding the element the caret currently lives in.
 */
export function sameShape(a: Block, b: Block): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'heading' && b.type === 'heading' && a.level !== b.level) return false;
  if (!isTextBlock(a) || !isTextBlock(b)) return false;
  if (a.spans.length !== b.spans.length) return false;
  // Both empty renders as <br> in each case; no text nodes to update.
  if (a.spans.length === 0) return true;
  return a.spans.every((span, index) => sameMarks(span, (b as TextBlock).spans[index]));
}

function sameMarks(a: Span, b: Span | undefined): boolean {
  if (!b || a.marks.length !== b.marks.length) return false;
  return a.marks.every((mark, index) => {
    const other = b.marks[index];
    if (!other || mark.type !== other.type) return false;
    return mark.type !== 'link' || (other.type === 'link' && mark.href === other.href);
  });
}
