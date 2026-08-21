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

export * from './communities.js';
export * from './provider.js';
export * from './scheduler.js';
