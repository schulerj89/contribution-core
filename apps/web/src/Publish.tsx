import { useState } from 'react';
import type { CommunityCandidate } from '@contribution/community';
import type { PolicyViolation } from '@contribution/core';

/**
 * Publish — the end of the journey, and the one place where waiting on the
 * network is CORRECT.
 *
 * That is a deliberate contrast with typing, where waiting never is. A
 * contribution is not real until it is durable, so this button genuinely waits:
 * for the local operation log to drain, and for every attachment to finish
 * uploading. Everywhere else in this prototype, blocking on I/O is a bug.
 *
 * The button is disabled rather than hidden when the draft is not ready. A
 * hidden control leaves the user with no idea what they are missing.
 */
export function Publish({
  selected,
  violations,
  pendingOps,
  onPublish,
}: {
  selected: CommunityCandidate | null;
  violations: readonly PolicyViolation[];
  pendingOps: number;
  onPublish: () => Promise<void>;
}) {
  const [state, setState] = useState<'idle' | 'publishing' | 'published'>('idle');

  const blocking = violations.filter((violation) => violation.blocking);
  const reason = !selected
    ? 'Choose a community first'
    : blocking.length > 0
      ? `${blocking.length} requirement${blocking.length === 1 ? '' : 's'} left`
      : null;

  if (state === 'published') {
    return (
      <div className="publish publish--done" data-publish-state="published">
        <span className="publish__tick">✓</span>
        <span>
          Published to <b>{selected?.community.name}</b>
        </span>
      </div>
    );
  }

  return (
    <div className="publish" data-publish-state={state} data-blocked={reason ? 'true' : 'false'}>
      <button
        type="button"
        className="publish__button"
        data-testid="publish"
        disabled={reason !== null || state === 'publishing'}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          setState('publishing');
          void onPublish()
            .then(() => setState('published'))
            // Staying in `idle` rather than inventing a success state: a failed
            // publish that looks published is the worst outcome here.
            .catch(() => setState('idle'));
        }}
      >
        {state === 'publishing' ? 'Publishing…' : 'Publish'}
      </button>
      <span className="publish__reason">
        {reason ??
          (pendingOps > 0
            ? `${pendingOps} edit${pendingOps === 1 ? '' : 's'} still syncing — publish waits for them`
            : 'Ready')}
      </span>
    </div>
  );
}
