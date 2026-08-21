import { useEffect, useState } from 'react';
import type { SyncStatus } from '@contribution/core';
import { isStalled } from '@contribution/core';
import { PROFILES } from '@contribution/sync';
import type { MockTransport, NetworkMode, SyncEngine } from '@contribution/sync';

/**
 * Sync status plus the network dial.
 *
 * The dial is not a toy: the same seeded profiles drive the Playwright tests,
 * so anything demonstrated here by hand is reproducible in CI. That is what
 * keeps the demo from being the only place a failure scenario has ever worked
 * (docs/TESTING.md §8).
 */
const MODES: NetworkMode[] = ['online', 'high-latency', 'intermittent', 'offline'];

const LABELS: Record<SyncStatus['state'], string> = {
  idle: 'synced',
  queued: 'queued',
  sending: 'sending',
  retrying: 'retrying',
  offline: 'offline',
  conflict: 'conflict',
};

export function SyncPanel({
  sync,
  transport,
}: {
  sync: SyncEngine | null;
  transport: MockTransport | null;
}) {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [mode, setMode] = useState<NetworkMode>('online');

  useEffect(() => {
    if (!sync) return;
    setStatus(sync.status);
    // Subscribe for transitions, and poll as a floor: queue depth changes
    // during a drain that produces no state change.
    const unsubscribe = sync.subscribe(setStatus);
    const handle = window.setInterval(() => setStatus(sync.status), 250);
    return () => {
      unsubscribe();
      window.clearInterval(handle);
    };
  }, [sync]);

  if (!status || !sync || !transport) return null;

  const setNetwork = (next: NetworkMode) => {
    setMode(next);
    transport.setProfile(PROFILES[next]);
    // `offline` is a client-side fact as well as a transport one: the engine
    // must stop trying, not just fail faster.
    sync.setOnline(next !== 'offline');
  };

  return (
    <div className="sync">
      <div className="sync__row">
        <span className={`sync__badge sync__badge--${status.state}`}>{LABELS[status.state]}</span>
        <span className="sync__facts">
          {status.queueDepth > 0 ? `${status.queueDepth} queued` : 'nothing queued'}
          {status.attempt > 0 ? ` · retry #${status.attempt}` : ''}
          {status.lastAckAt ? ` · last ack ${timeAgo(status.lastAckAt)}` : ' · never synced'}
        </span>
        {status.state === 'conflict' && (
          <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => sync.resolveConflict()}>
            Resolve
          </button>
        )}
      </div>

      <div className="sync__row">
        <span className="sync__label">network</span>
        {MODES.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={mode === option}
            // Keep focus in the editor so you can type straight through a
            // network change — which is the whole point of the demo.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setNetwork(option)}
          >
            {option}
          </button>
        ))}
      </div>

      {isStalled(status.state) && (
        <p className="sync__note">
          {status.state === 'offline'
            ? 'Editing continues and every change is queued locally. Nothing is lost; nothing is sent.'
            : 'Sync has halted and needs resolution. New edits keep queueing behind it rather than being dropped.'}
        </p>
      )}
    </div>
  );
}

function timeAgo(timestamp: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 2) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  return `${Math.round(seconds / 60)}m ago`;
}
