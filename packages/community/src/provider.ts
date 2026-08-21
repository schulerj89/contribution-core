/**
 * The mock recommendation provider.
 *
 * Deterministic and abortable. Two things it demonstrates, neither of which is
 * a ranking model:
 *
 *   1. The CONTRACT — an intent in, scored candidates with REQUIRED reasons out.
 *   2. The FAILURE BEHAVIOUR — slow, failing, and superseded requests, none of
 *      which may affect typing.
 *
 * We are not pretending to reproduce a real ranking model (docs/COMMUNITY.md).
 */

import type { CommunityId, ContributionIntent } from '@contribution/core';
import { COMMUNITIES } from './communities.js';
import type { CommunityRecord } from './communities.js';
import type { CommunityCandidate, RecommendationProvider, RecommendationReason } from './index.js';

export interface RecommendationFailureProfile {
  readonly latencyMs: number;
  /** 0..1. Deterministic given the seed and the request count. */
  readonly failureRate: number;
  readonly seed: number;
}

export const RESPONSIVE_PROFILE: RecommendationFailureProfile = {
  latencyMs: 180,
  failureRate: 0,
  seed: 1,
};

export interface MockProviderOptions {
  readonly profile?: RecommendationFailureProfile;
  /** Injected so tests contain no timers. */
  readonly delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly maxResults?: number;
}

const DEFAULT_MAX_RESULTS = 5;

export class MockRecommendationProvider implements RecommendationProvider {
  private profile: RecommendationFailureProfile;
  private readonly delay: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly maxResults: number;
  private requests = 0;

  constructor(options: MockProviderOptions = {}) {
    this.profile = options.profile ?? RESPONSIVE_PROFILE;
    this.maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
    this.delay = options.delay ?? defaultDelay;
  }

  setProfile(profile: RecommendationFailureProfile): void {
    this.profile = profile;
    this.requests = 0;
  }

  get requestCount(): number {
    return this.requests;
  }

  async recommend(
    intent: ContributionIntent,
    signal: AbortSignal,
  ): Promise<readonly CommunityCandidate[]> {
    this.requests += 1;
    const index = this.requests;

    await this.delay(this.profile.latencyMs, signal);

    // Checked AFTER the delay as well as inside it: a request superseded while
    // in flight must not return, or a stale response overwrites fresher
    // results. Ignoring the value at the call site is not enough — the point of
    // AbortSignal is that the work stops.
    if (signal.aborted) throw abortError();

    if (this.profile.failureRate > 0 && deterministicChance(this.profile.seed, index) < this.profile.failureRate) {
      throw new Error('recommendation service unavailable');
    }

    return this.rank(intent);
  }

  async getPolicy(communityId: CommunityId, signal: AbortSignal): Promise<CommunityRecord['policy']> {
    await this.delay(Math.round(this.profile.latencyMs / 2), signal);
    if (signal.aborted) throw abortError();

    const record = COMMUNITIES.find((entry) => entry.summary.id === communityId);
    if (!record) throw new Error(`unknown community ${communityId}`);
    return record.policy;
  }

  /**
   * Score every community, keep the best few.
   *
   * Ties break on community id so the ordering is stable across runs — a panel
   * that reshuffles equally-scored suggestions between keystrokes looks broken.
   */
  private rank(intent: ContributionIntent): readonly CommunityCandidate[] {
    const terms = new Set(intent.topicTerms);

    return COMMUNITIES.map((record) => scoreCommunity(record, intent, terms))
      .filter((scored): scored is CommunityCandidate => scored !== null)
      .sort((a, b) => b.score - a.score || (a.community.id < b.community.id ? -1 : 1))
      .slice(0, this.maxResults);
  }
}

function scoreCommunity(
  record: CommunityRecord,
  intent: ContributionIntent,
  terms: ReadonlySet<string>,
): CommunityCandidate | null {
  // `reasons` is non-empty BY CONTRACT: an unexplained recommendation is not
  // actionable, and a community with nothing to say for itself is not a
  // candidate. That is why this returns null rather than a zero score.
  const reasons: RecommendationReason[] = [];
  let score = 0;

  for (const affinity of record.affinities) {
    if (terms.has(affinity)) {
      reasons.push({ kind: 'topic-match', term: affinity });
      score += 0.3;
    }
  }

  for (const format of intent.formatsUsed) {
    if (record.policy.allowedFormats.includes(format)) continue;
    // A community that cannot accept what the user has written is not a
    // suggestion, however well the topics match.
    return null;
  }

  if (record.member) {
    reasons.push({ kind: 'member-of' });
    score += 0.2;
  }
  if (record.activity >= 0.7) {
    reasons.push({ kind: 'recent-activity' });
    score += 0.1 * record.activity;
  }

  const [first, ...rest] = reasons;
  if (!first) return null;

  return {
    community: record.summary,
    score: Math.min(1, score),
    reasons: [first, ...rest],
    policy: record.policy,
  };
}

/** Stable pseudo-randomness from (seed, request index). No global RNG. */
function deterministicChance(seed: number, index: number): number {
  let h = (seed * 0x9e3779b1 + index * 0x85ebca6b) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2545f491) >>> 0;
  return (h >>> 8) / 0x1000000;
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

function defaultDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const handle = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(handle);
        reject(abortError());
      },
      { once: true },
    );
  });
}
