/**
 * Span algebra.
 *
 * Every text operation reduces to slicing and re-normalizing a block's span
 * list, so correctness here is load-bearing for the whole model.
 *
 * The normalization invariant matters more than it looks: conformance fixtures
 * compare documents by deep equality across platforms, so two documents that
 * *render* identically must also *be* identical. Without a canonical form,
 * `[{ab, bold}]` and `[{a, bold}, {b, bold}]` would be a spurious cross-platform
 * failure.
 */

import type { Mark, MarkType, Span } from './document.js';
import { OperationError } from './errors.js';

/** Canonical mark ordering. Fixed so every platform serializes marks the same. */
const MARK_ORDER: Record<MarkType, number> = { bold: 0, italic: 1, link: 2 };

/** Marks are keyed by type: a span has at most one mark of each type. */
export function getMark(marks: readonly Mark[], type: MarkType): Mark | undefined {
  return marks.find((mark) => mark.type === type);
}

export function hasMark(marks: readonly Mark[], type: MarkType): boolean {
  return marks.some((mark) => mark.type === type);
}

export function markEquals(a: Mark, b: Mark): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'link' && b.type === 'link') return a.href === b.href;
  return true;
}

export function sortMarks(marks: readonly Mark[]): Mark[] {
  return [...marks].sort((a, b) => MARK_ORDER[a.type] - MARK_ORDER[b.type]);
}

/** Canonical form: at most one mark per type, ordered by MARK_ORDER. */
export function normalizeMarks(marks: readonly Mark[]): Mark[] {
  const byType = new Map<MarkType, Mark>();
  for (const mark of marks) byType.set(mark.type, mark);
  return sortMarks([...byType.values()]);
}

export function marksEqual(a: readonly Mark[], b: readonly Mark[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i] as Mark;
    const right = b[i] as Mark;
    if (!markEquals(left, right)) return false;
  }
  return true;
}

/** Adding a mark replaces any existing mark of the same type (e.g. re-linking). */
export function withMark(marks: readonly Mark[], mark: Mark): Mark[] {
  return normalizeMarks([...marks.filter((m) => m.type !== mark.type), mark]);
}

export function withoutMark(marks: readonly Mark[], type: MarkType): Mark[] {
  return normalizeMarks(marks.filter((m) => m.type !== type));
}

/**
 * Canonical span form:
 *   - marks within each span normalized and ordered
 *   - empty spans dropped entirely (an empty block is `spans: []`)
 *   - adjacent spans with equal mark sets merged
 */
export function normalizeSpans(spans: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const span of spans) {
    if (span.text.length === 0) continue;
    const marks = normalizeMarks(span.marks);
    const previous = out[out.length - 1];
    if (previous && marksEqual(previous.marks, marks)) {
      out[out.length - 1] = { text: previous.text + span.text, marks: previous.marks };
    } else {
      out.push({ text: span.text, marks });
    }
  }
  return out;
}

export function spansText(spans: readonly Span[]): string {
  let text = '';
  for (const span of spans) text += span.text;
  return text;
}

export function spansLength(spans: readonly Span[]): number {
  let length = 0;
  for (const span of spans) length += span.text.length;
  return length;
}

/**
 * Locate an offset within a span list.
 *
 * At a span boundary this resolves to the PRECEDING span, so text typed at the
 * end of a bold run inherits bold — which is what users expect.
 *
 * Throws on an out-of-range offset rather than returning a clamped result. An
 * earlier version returned `{ spanIndex: spans.length, spanOffset: 0 }` for a
 * past-the-end offset: two meaningless fields, no error, and a caller free to
 * act on them.
 */
export function locateOffset(
  spans: readonly Span[],
  offset: number,
): { spanIndex: number; spanOffset: number } {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new OperationError('OFFSET_OUT_OF_RANGE', `offset ${offset} must be a non-negative integer`, {
      offset,
    });
  }
  let consumed = 0;
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i] as Span;
    if (offset <= consumed + span.text.length) {
      return { spanIndex: i, spanOffset: offset - consumed };
    }
    consumed += span.text.length;
  }
  // Only reachable for an empty span list, where offset 0 is the sole valid
  // position; a non-empty list always returns from the loop for offset <= total.
  if (offset === consumed) return { spanIndex: 0, spanOffset: 0 };
  throw new OperationError(
    'OFFSET_OUT_OF_RANGE',
    `offset ${offset} exceeds span list of length ${consumed}`,
    { offset, length: consumed },
  );
}

/**
 * Marks that text inserted at `offset` should inherit.
 *
 * At offset 0 there is no preceding span, so this necessarily resolves RIGHT
 * and inherits from the following span — typing at the start of a bold
 * paragraph continues bold. That asymmetry is deliberate and is pinned by
 * `fixtures/operations/mark-inheritance-at-offset-zero.json`, because a native
 * client would just as plausibly return no marks there.
 */
export function marksAtOffset(spans: readonly Span[], offset: number): Mark[] {
  if (spans.length === 0) return [];
  const { spanIndex } = locateOffset(spans, offset);
  const span = spans[Math.min(spanIndex, spans.length - 1)];
  return span ? normalizeMarks(span.marks) : [];
}

/** The sub-spans covering `[start, end)`. Normalized. */
export function sliceSpans(spans: readonly Span[], start: number, end: number): Span[] {
  if (end <= start) return [];
  const out: Span[] = [];
  let consumed = 0;
  for (const span of spans) {
    const spanStart = consumed;
    const spanEnd = consumed + span.text.length;
    consumed = spanEnd;
    if (spanEnd <= start) continue;
    if (spanStart >= end) break;
    const from = Math.max(0, start - spanStart);
    const to = Math.min(span.text.length, end - spanStart);
    out.push({ text: span.text.slice(from, to), marks: normalizeMarks(span.marks) });
  }
  return normalizeSpans(out);
}

/** Insert spans at `offset`, splitting whichever span straddles it. */
export function insertSpansAt(
  spans: readonly Span[],
  offset: number,
  inserted: readonly Span[],
): Span[] {
  const total = spansLength(spans);
  return normalizeSpans([
    ...sliceSpans(spans, 0, offset),
    ...inserted,
    ...sliceSpans(spans, offset, total),
  ]);
}

/** Remove `[offset, offset + length)`. */
export function deleteSpansAt(spans: readonly Span[], offset: number, length: number): Span[] {
  const total = spansLength(spans);
  return normalizeSpans([
    ...sliceSpans(spans, 0, offset),
    ...sliceSpans(spans, offset + length, total),
  ]);
}

/**
 * Apply a mark transform to `[start, end)`, leaving the rest untouched.
 * Used by both AddMark and RemoveMark.
 */
export function mapMarksInRange(
  spans: readonly Span[],
  start: number,
  end: number,
  transform: (marks: readonly Mark[]) => Mark[],
): Span[] {
  if (end <= start) return normalizeSpans(spans);
  const total = spansLength(spans);
  const middle = sliceSpans(spans, start, end).map((span) => ({
    text: span.text,
    marks: normalizeMarks(transform(span.marks)),
  }));
  return normalizeSpans([
    ...sliceSpans(spans, 0, start),
    ...middle,
    ...sliceSpans(spans, end, total),
  ]);
}

/**
 * Maximal runs of `[start, end)` that share the same mark-of-`type` state.
 *
 * This is what makes mark operations invertible: to undo "bold this range" we
 * must remove bold from exactly the parts that were not already bold, and
 * restore the previous href on any part that carried a different link.
 */
export function markRuns(
  spans: readonly Span[],
  start: number,
  end: number,
  type: MarkType,
): { from: number; to: number; mark: Mark | undefined }[] {
  const runs: { from: number; to: number; mark: Mark | undefined }[] = [];
  let consumed = 0;
  for (const span of spans) {
    const spanStart = consumed;
    const spanEnd = consumed + span.text.length;
    consumed = spanEnd;
    if (spanEnd <= start) continue;
    if (spanStart >= end) break;
    const from = Math.max(spanStart, start);
    const to = Math.min(spanEnd, end);
    const mark = getMark(span.marks, type);
    const previous = runs[runs.length - 1];
    if (
      previous &&
      previous.to === from &&
      ((previous.mark === undefined && mark === undefined) ||
        (previous.mark !== undefined && mark !== undefined && markEquals(previous.mark, mark)))
    ) {
      previous.to = to;
    } else {
      runs.push(mark === undefined ? { from, to, mark: undefined } : { from, to, mark });
    }
  }
  return runs;
}

/**
 * Marks carried by EVERY character of a range.
 *
 * What a toolbar should show for a selection. Reading marks from the focus
 * point alone is wrong in an ordinary case: select a bold word right-to-left
 * and the focus sits at the left boundary, outside the bold run, so the Bold
 * button stays dark while bold text is selected.
 *
 * "Every character" rather than "any character" matches how toggling works —
 * bolding a partly-bold selection bolds all of it — so the button state and
 * the button action agree.
 */
export function commonMarks(spans: readonly Span[], start: number, end: number): Mark[] {
  if (end <= start) return marksAtOffset(spans, start);

  const covered = sliceSpans(spans, start, end);
  const first = covered[0];
  if (!first) return [];

  return first.marks.filter((mark) =>
    covered.every((span) => {
      const other = getMark(span.marks, mark.type);
      return other !== undefined && markEquals(mark, other);
    }),
  );
}
