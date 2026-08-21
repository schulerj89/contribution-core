import { useEffect, useState } from 'react';
import type {
  CommunityCandidate,
  RecommendationReason,
  RecommendationScheduler,
  RecommendationState,
} from '@contribution/community';
import { initialRecommendationState } from '@contribution/community';
import type { PolicyViolation } from '@contribution/core';

/**
 * "Where does this belong?" — the step of the journey that is not an editor.
 *
 * Everything here is latency-tolerant and runs off the typing path. If the
 * provider takes five seconds or fails outright, this panel goes stale or shows
 * an error and typing is unaffected. That is asserted, not hoped for.
 */
export function CommunityPanel({
  scheduler,
  violations,
  title,
  onTitleChange,
  onFieldChange,
  fieldValues,
}: {
  scheduler: RecommendationScheduler | null;
  violations: readonly PolicyViolation[];
  title: string;
  onTitleChange: (value: string) => void;
  onFieldChange: (kind: string, value: string) => void;
  fieldValues: Readonly<Record<string, string>>;
}) {
  const [state, setState] = useState<RecommendationState>(initialRecommendationState);

  useEffect(() => {
    if (!scheduler) return;
    setState(scheduler.getState());
    return scheduler.subscribe(setState);
  }, [scheduler]);

  const selected = state.selected;

  return (
    <div className="community" data-recommendation-status={state.status}>
      <input
        className="community__title"
        placeholder="Title"
        value={title}
        onChange={(event) => onTitleChange(event.target.value)}
        aria-label="Post title"
      />

      <div className="community__header">
        <span className="community__label">where it belongs</span>
        <span className="community__status">
          {state.status === 'pending' && 'looking…'}
          {state.status === 'error' && `couldn't refresh — showing last results`}
          {state.status === 'ready' && state.stale && 'updating…'}
          {state.status === 'ready' && !state.stale && `${state.candidates.length} suggestions`}
          {state.status === 'idle' && 'start typing'}
        </span>
      </div>

      <ul className="community__list">
        {state.candidates.map((candidate) => (
          <li key={candidate.community.id}>
            <button
              type="button"
              className={
                selected?.community.id === candidate.community.id
                  ? 'community__item community__item--selected'
                  : 'community__item'
              }
              data-community={candidate.community.id}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void scheduler?.selectCommunity(candidate.community.id)}
            >
              <span className="community__name">{candidate.community.name}</span>
              <span className="community__members">
                {formatCount(candidate.community.memberCount)}
              </span>
              {/* Reasons are non-empty by contract: an unexplained suggestion
                  is not actionable, and the user cannot tell a good one from a
                  bad one without them. */}
              <span className="community__reasons">
                {candidate.reasons.slice(0, 3).map(describeReason).join(' · ')}
              </span>
            </button>
          </li>
        ))}
      </ul>

      {selected && <PolicyChecklist candidate={selected} violations={violations} fieldValues={fieldValues} onFieldChange={onFieldChange} />}
    </div>
  );
}

function PolicyChecklist({
  candidate,
  violations,
  fieldValues,
  onFieldChange,
}: {
  candidate: CommunityCandidate;
  violations: readonly PolicyViolation[];
  fieldValues: Readonly<Record<string, string>>;
  onFieldChange: (kind: string, value: string) => void;
}) {
  const blocking = violations.filter((violation) => violation.blocking);

  return (
    <div className="policy" data-violations={violations.length}>
      <div className="community__header">
        <span className="community__label">{candidate.community.name} requires</span>
        <span className={blocking.length === 0 ? 'policy__ok' : 'policy__blocked'}>
          {blocking.length === 0 ? 'ready to publish' : `${blocking.length} to fix`}
        </span>
      </div>

      {candidate.policy.requiredFields.map((field) => (
        <label key={field.kind} className="policy__field">
          <span>{field.label}</span>
          {field.options ? (
            <select
              value={fieldValues[field.kind] ?? ''}
              onChange={(event) => onFieldChange(field.kind, event.target.value)}
            >
              <option value="">Choose…</option>
              {field.options.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          ) : (
            <input
              value={fieldValues[field.kind] ?? ''}
              onChange={(event) => onFieldChange(field.kind, event.target.value)}
            />
          )}
        </label>
      ))}

      <ul className="policy__violations">
        {violations.map((violation, index) => (
          <li key={`${violation.code}-${index}`} data-violation={violation.code}>
            {violation.message}
          </li>
        ))}
      </ul>

      {candidate.policy.rules.length > 0 && (
        <ul className="policy__rules">
          {candidate.policy.rules.map((rule) => (
            <li key={rule.id}>
              <b>{rule.title}</b> — {rule.description}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function describeReason(reason: RecommendationReason): string {
  switch (reason.kind) {
    case 'topic-match':
      return `mentions “${reason.term}”`;
    case 'format-supported':
      return `accepts ${reason.format}`;
    case 'recent-activity':
      return 'active lately';
    case 'member-of':
      return 'you’re a member';
  }
}

function formatCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}K`;
  return String(count);
}
