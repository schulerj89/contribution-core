/**
 * Deriving a ContributionIntent. Pure, deterministic, no clock.
 *
 * Same document and title must produce the same intent on every platform, or
 * two clients get different recommendations for the same draft. Covered by a
 * conformance fixture.
 *
 * `O(document)`, so this runs debounced on idle and NEVER per keystroke. The
 * hot-path guard would catch it if it drifted.
 */

import { blockText, documentCharCount } from './blocks.js';
import { isTextBlock } from './document.js';
import type { ContributionDocument } from './document.js';
import type { DraftId } from './ids.js';
import type { FormatType } from './formats.js';
import { INTENT_MAX_TOPIC_TERMS, INTENT_SUMMARY_MAX_CHARS } from './intent.js';
import type { ContributionIntent } from './intent.js';
import { getMark } from './spans.js';

/**
 * Words carrying no topical signal.
 *
 * Deliberately small and English-only, and that is a stated limitation rather
 * than an oversight: real topic extraction is a language problem, and a
 * plausible-looking multilingual stoplist here would misrepresent what this
 * does. See docs/COMMUNITY.md — the point is the CONTRACT and the scheduling,
 * not the ranking.
 */
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'of', 'to', 'in', 'on', 'at', 'for',
  'with', 'is', 'are', 'was', 'were', 'be', 'been', 'it', 'its', 'this', 'that',
  'these', 'those', 'i', 'you', 'he', 'she', 'we', 'they', 'my', 'your', 'our',
  'as', 'by', 'from', 'not', 'no', 'so', 'do', 'does', 'did', 'have', 'has',
  'had', 'will', 'would', 'can', 'could', 'should', 'about', 'into', 'than',
  'then', 'there', 'here', 'what', 'when', 'where', 'how', 'why', 'all', 'any',
]);

const MIN_TERM_LENGTH = 3;

export function deriveIntent(
  doc: ContributionDocument,
  draftId: DraftId,
  title: string | null,
): ContributionIntent {
  const text = doc.blocks.map(blockText).filter(Boolean).join('\n');
  const charCount = documentCharCount(doc);
  const formatsUsed = detectFormats(doc);

  const intent: Omit<ContributionIntent, 'contentHash'> = {
    draftId,
    title: title && title.length > 0 ? title : null,
    // Truncated, always. This is the field that would otherwise become "send
    // the whole draft to a third party" one refactor from now.
    textSummary: text.slice(0, INTENT_SUMMARY_MAX_CHARS),
    topicTerms: extractTopicTerms(`${title ?? ''} ${text}`),
    formatsUsed,
    hasMedia: formatsUsed.includes('image') || formatsUsed.includes('video'),
    charCount,
    blockCount: doc.blocks.length,
  };

  return { ...intent, contentHash: hashIntent(intent) };
}

/**
 * Formats actually present, in a fixed order.
 *
 * Order is part of the contract: a set iterated in insertion order would make
 * the hash depend on where the user happened to add a link first, and two
 * identical documents would then produce different hashes.
 */
function detectFormats(doc: ContributionDocument): FormatType[] {
  let hasText = false;
  let hasLink = false;
  let hasImage = false;
  let hasPoll = false;

  for (const block of doc.blocks) {
    // Dispatched on the concrete type. The `else` branch used to mean "image",
    // which quietly reported a poll as an image the moment a second non-text
    // block type existed.
    if (isTextBlock(block)) {
      if (block.spans.length > 0) hasText = true;
      for (const span of block.spans) {
        if (getMark(span.marks, 'link')) hasLink = true;
      }
    } else if (block.type === 'media') {
      hasImage = true;
    } else {
      hasPoll = true;
    }
  }

  const out: FormatType[] = [];
  if (hasText) out.push('text');
  if (hasImage) out.push('image');
  if (hasLink) out.push('link');
  if (hasPoll) out.push('poll');
  return out;
}

/**
 * Frequency-ranked terms, capped.
 *
 * Ties broken alphabetically so the result is deterministic — without that,
 * two runs over the same document can order terms differently and the content
 * hash flickers, which is exactly the instability the hash exists to prevent.
 */
function extractTopicTerms(source: string): string[] {
  const counts = new Map<string, number>();

  for (const raw of source.toLowerCase().split(/[^\p{L}\p{N}'-]+/u)) {
    const term = raw.replace(/^['-]+|['-]+$/g, '');
    if (term.length < MIN_TERM_LENGTH || STOP_WORDS.has(term)) continue;
    counts.set(term, (counts.get(term) ?? 0) + 1);
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, INTENT_MAX_TOPIC_TERMS)
    .map(([term]) => term);
}

/**
 * Stable hash over the intent's fields.
 *
 * FNV-1a: small, dependency-free, and — the property that matters — trivially
 * reimplementable in Swift and Kotlin. A JS-specific hash would make the
 * "suppress redundant requests" behaviour unportable, and a cryptographic one
 * would be async in the browser for no benefit. Collisions cost a skipped
 * refresh, not correctness.
 */
export function hashIntent(intent: Omit<ContributionIntent, 'contentHash'>): string {
  const canonical = [
    intent.title ?? '',
    intent.textSummary,
    intent.topicTerms.join(','),
    intent.formatsUsed.join(','),
    String(intent.hasMedia),
    String(intent.charCount),
    String(intent.blockCount),
  ].join('');

  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i += 1) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
