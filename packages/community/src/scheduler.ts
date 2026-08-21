/**
 * The recommendation scheduler.
 *
 * This is the most likely place in the whole prototype for someone to
 * accidentally put a network call on the typing path, so every guard here
 * exists against that one mistake:
 *
 *   post-paint   never inside the input task
 *   debounce     do not recompute mid-word
 *   content hash do not re-query when nothing meaningful changed
 *   abort        a superseded request must STOP, not merely be ignored
 *
 * The last one matters more than it looks. Ignoring a stale response at the
 * call site still leaves it racing to overwrite fresher results, and still
 * costs the request.
 */

import { deriveIntent } from '@contribution/core';
import type { CommunityId, ContributionDocument, DraftId } from '@contribution/core';
import type { CommunityCandidate, RecommendationProvider } from './index.js';

/** Inactivity required before recomputing. Long enough not to fire mid-word. */
export const RECOMMENDATION_DEBOUNCE_MS = 400;

export interface RecommendationState {
  readonly status: 'idle' | 'pending' | 'ready' | 'error';
  /** Retained while pending and on error, so the panel never blanks out. */
  readonly candidates: readonly CommunityCandidate[];
  readonly selected: CommunityCandidate | null;
  readonly lastUpdatedAt: number | null;
  readonly error: string | null;
  /** True when results predate the current document. Shown, not hidden. */
  readonly stale: boolean;
}

export const initialRecommendationState: RecommendationState = {
  status: 'idle',
  candidates: [],
  selected: null,
  lastUpdatedAt: null,
  error: null,
  stale: false,
};

export interface SchedulerOptions {
  readonly provider: RecommendationProvider;
  readonly draftId: DraftId;
  readonly now: () => number;
  /** Runs a callback after the next paint. Never inside the input task. */
  readonly scheduleAfterPaint: (callback: () => void) => void;
  /** Injected so tests need no real timers. Returns a cancel function. */
  readonly setTimer: (delayMs: number, callback: () => void) => () => void;
  readonly debounceMs?: number;
  readonly onError?: (error: unknown) => void;
}

export class RecommendationScheduler {
  private readonly options: SchedulerOptions;
  private readonly debounceMs: number;
  private readonly listeners = new Set<(state: RecommendationState) => void>();

  private state: RecommendationState = initialRecommendationState;
  private document: ContributionDocument | null = null;
  private title: string | null = null;
  private lastHash: string | null = null;
  private cancelTimer: (() => void) | null = null;
  private inFlight: AbortController | null = null;
  private disposed = false;

  constructor(options: SchedulerOptions) {
    this.options = options;
    this.debounceMs = options.debounceMs ?? RECOMMENDATION_DEBOUNCE_MS;
  }

  getState(): RecommendationState {
    return this.state;
  }

  subscribe(listener: (state: RecommendationState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Called post-paint when the document changes.
   *
   * Stores a reference and restarts the debounce. Deriving the intent here
   * would be `O(document)` on a path that runs after every edit; it happens
   * once the user pauses instead.
   */
  documentChanged(document: ContributionDocument, title: string | null): void {
    if (this.disposed) return;
    this.document = document;
    this.title = title;

    if (this.state.status === 'ready' && !this.state.stale) {
      this.setState({ ...this.state, stale: true });
    }

    this.cancelTimer?.();
    this.cancelTimer = this.options.setTimer(this.debounceMs, () => {
      this.cancelTimer = null;
      this.options.scheduleAfterPaint(() => this.refresh());
    });
  }

  /** Force a refresh, ignoring the debounce but not the hash check. */
  refreshNow(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.refresh();
  }

  async selectCommunity(communityId: CommunityId): Promise<void> {
    const candidate = this.state.candidates.find((entry) => entry.community.id === communityId);
    if (candidate) {
      // Already have the policy from the recommendation; no round trip.
      this.setState({ ...this.state, selected: candidate });
      return;
    }

    const controller = new AbortController();
    try {
      const policy = await this.options.provider.getPolicy(communityId, controller.signal);
      const known = this.state.candidates.find((entry) => entry.community.id === communityId);
      if (known) this.setState({ ...this.state, selected: { ...known, policy } });
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  clearSelection(): void {
    this.setState({ ...this.state, selected: null });
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.inFlight?.abort();
    this.inFlight = null;
    this.listeners.clear();
  }

  // -------------------------------------------------------------------------

  private refresh(): void {
    if (this.disposed || !this.document) return;

    const intent = deriveIntent(this.document, this.options.draftId, this.title);

    // Nothing meaningful changed — typing a character rarely changes the
    // intent, and re-querying on every pause would make the panel flicker.
    if (intent.contentHash === this.lastHash) {
      if (this.state.stale) this.setState({ ...this.state, stale: false });
      return;
    }
    this.lastHash = intent.contentHash;

    // Supersede: stop the previous request rather than ignoring its result.
    this.inFlight?.abort();
    const controller = new AbortController();
    this.inFlight = controller;

    this.setState({ ...this.state, status: 'pending', error: null });

    void this.options.provider
      .recommend(intent, controller.signal)
      .then((candidates) => {
        if (controller.signal.aborted || this.disposed) return;
        this.inFlight = null;
        this.setState({
          status: 'ready',
          candidates,
          // Keep the selection if it is still on offer; otherwise keep it
          // anyway — the user chose it, and a recommendation refresh is not a
          // reason to silently unselect a community.
          selected: this.state.selected,
          lastUpdatedAt: this.options.now(),
          error: null,
          stale: false,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || this.disposed) return;
        this.inFlight = null;
        this.options.onError?.(error);
        // Candidates are RETAINED. Blanking the panel on a transient failure
        // throws away results that are still perfectly useful.
        this.setState({
          ...this.state,
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  private setState(next: RecommendationState): void {
    this.state = next;
    for (const listener of this.listeners) listener(next);
  }
}
