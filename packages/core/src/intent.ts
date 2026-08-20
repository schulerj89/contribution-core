/**
 * ContributionIntent — a bounded summary of a draft.
 *
 * Deliberately NOT the document. Three reasons, in priority order
 * (docs/COMMUNITY.md):
 *
 *   1. Privacy — a recommendation service should not receive a full unpublished
 *      draft. Fixing the shape here means no later feature widens it quietly.
 *   2. Cost — derivation is O(document) and therefore must be debounced and run
 *      on idle, never per keystroke.
 *   3. Stability — typing one character rarely changes the intent, so
 *      recommendations should not flicker. `contentHash` makes "did anything
 *      meaningful change?" cheap to answer.
 */

import type { DraftId } from './ids.js';
import type { ContributionDocument } from './document.js';
import type { FormatType } from './formats.js';

/** Truncation bound for the text summary, in UTF-16 code units. */
export const INTENT_SUMMARY_MAX_CHARS = 500;

/** Upper bound on extracted topic terms. */
export const INTENT_MAX_TOPIC_TERMS = 12;

export interface ContributionIntent {
  readonly draftId: DraftId;
  readonly title: string | null;
  /** Truncated to INTENT_SUMMARY_MAX_CHARS. Never the full document. */
  readonly textSummary: string;
  readonly topicTerms: readonly string[];
  readonly formatsUsed: readonly FormatType[];
  readonly hasMedia: boolean;
  readonly charCount: number;
  readonly blockCount: number;
  /**
   * Stable hash of the fields above. Used to suppress redundant recommendation
   * requests — same hash means no new query.
   */
  readonly contentHash: string;
}

/**
 * Pure and deterministic: the same document and title must produce the same
 * intent on every platform, or two clients get different recommendations for
 * the same draft. Covered by conformance fixtures.
 */
export type DeriveIntent = (
  doc: ContributionDocument,
  draftId: DraftId,
  title: string | null,
) => ContributionIntent;
