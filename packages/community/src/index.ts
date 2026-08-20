/**
 * @contribution/community — "where does this belong?"
 *
 * A latency-tolerant feature attached to a latency-critical surface, which
 * makes it the most likely place for someone to accidentally put a network call
 * on the typing path. Every scheduling guard here exists for that reason.
 * See docs/COMMUNITY.md.
 *
 * Milestone 1 ships contracts. Implementation lands in Milestone 10.
 */

import type {
  CommunityContributionPolicy,
  CommunityId,
  ContributionIntent,
  FormatType,
} from '@contribution/core';

export interface CommunitySummary {
  readonly id: CommunityId;
  readonly name: string;
  readonly memberCount: number;
  readonly iconUrl: string | null;
  readonly description: string;
}

/**
 * `reasons` is non-empty BY CONTRACT.
 *
 * An unexplained recommendation is not actionable — the user cannot tell a good
 * suggestion from a bad one, and neither can we when debugging ranking. Making
 * it structurally required means no provider can ship a black box through this
 * interface.
 */
export type RecommendationReason =
  | { readonly kind: 'topic-match'; readonly term: string }
  | { readonly kind: 'format-supported'; readonly format: FormatType }
  | { readonly kind: 'recent-activity' }
  | { readonly kind: 'member-of' };

export interface CommunityCandidate {
  readonly community: CommunitySummary;
  /** 0..1 */
  readonly score: number;
  readonly reasons: readonly [RecommendationReason, ...RecommendationReason[]];
  readonly policy: CommunityContributionPolicy;
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export interface RecommendationProvider {
  /**
   * Receives the bounded ContributionIntent, never the document.
   * MUST honor `signal`: a superseded request has to be cancelled, not merely
   * ignored — an ignored response is still racing to overwrite fresher results.
   */
  recommend(intent: ContributionIntent, signal: AbortSignal): Promise<readonly CommunityCandidate[]>;
  getPolicy(communityId: CommunityId, signal: AbortSignal): Promise<CommunityContributionPolicy>;
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

/** Inactivity required before recomputing intent. Long enough not to fire
 *  mid-word, short enough to feel responsive when the user pauses. */
export const RECOMMENDATION_DEBOUNCE_MS = 400;

/**
 * Layered guards, each against the same mistake:
 *   debounce   — do not recompute mid-word
 *   idle       — do not compete with a frame
 *   hash check — do not re-query when nothing meaningful changed
 *   abort      — do not let a stale response win a race
 */
export interface RecommendationScheduler {
  /** Called post-paint on document change. Never inside the input task. */
  notifyDocumentChanged(): void;
  subscribe(listener: (state: RecommendationState) => void): () => void;
  /** User picked a community; loads and caches its policy. */
  selectCommunity(communityId: CommunityId): Promise<void>;
  dispose(): void;
}

export interface RecommendationState {
  readonly status: 'idle' | 'pending' | 'ready' | 'error';
  /** Retained while `pending` and on `error`, so the panel never blanks out. */
  readonly candidates: readonly CommunityCandidate[];
  readonly selected: CommunityCandidate | null;
  readonly lastUpdatedAt: number | null;
  readonly error: string | null;
  /** True when results predate the current document. Shown, not hidden. */
  readonly stale: boolean;
}

// ---------------------------------------------------------------------------
// Failure Lab
// ---------------------------------------------------------------------------

/**
 * The mock provider is deterministic and seeded: a demo that depends on a live
 * ranking model is a demo that fails on stage, and tests need to assert exact
 * candidate ordering.
 */
export interface RecommendationFailureProfile {
  readonly latencyMs: number;
  readonly failureRate: number;
  readonly seed: number;
}
