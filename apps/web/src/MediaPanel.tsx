import { useEffect, useRef, useState } from 'react';
import type { UploadId } from '@contribution/core';
import type { UploadManager, UploadSession } from '@contribution/media';
import { progressOf } from '@contribution/media';

/**
 * Attachments.
 *
 * Progress lives in the upload manager, not the document, so nothing here
 * causes a document mutation — a progress tick must not become an undo entry.
 * The panel subscribes to the manager directly and re-renders itself; the
 * editor is not involved and does not re-render while a file uploads.
 */
export function MediaPanel({
  manager,
  onAttach,
  failAt60,
  onToggleFailAt60,
}: {
  manager: UploadManager | null;
  onAttach: (file: File) => void;
  failAt60: boolean;
  onToggleFailAt60: (next: boolean) => void;
}) {
  const [sessions, setSessions] = useState<readonly UploadSession[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!manager) return;
    const publish = (map: ReadonlyMap<UploadId, UploadSession>) => setSessions([...map.values()]);
    publish(manager.sessions);
    return manager.subscribe(publish);
  }, [manager]);

  return (
    <div className="media" data-uploads={sessions.length}>
      <div className="community__header">
        <span className="community__label">attachments</span>
        <label className="media__lab" title="Failure Lab: drop the connection as the upload crosses 60%">
          <input
            type="checkbox"
            data-testid="fail-at-60"
            checked={failAt60}
            onChange={(event) => onToggleFailAt60(event.target.checked)}
          />
          fail at 60%
        </label>
        <button
          type="button"
          className="media__attach"
          // preventDefault keeps the caret in the document: clicking a button
          // must not cost the user their place in the post.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => inputRef.current?.click()}
        >
          Attach image
        </button>
      </div>

      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        data-testid="file-input"
        style={{ display: 'none' }}
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) onAttach(file);
          // Reset so re-selecting the same file fires `change` again.
          event.target.value = '';
        }}
      />

      <ul className="media__list">
        {sessions.map((session) => (
          <li
            key={session.uploadId}
            className="media__item"
            data-upload-state={session.state}
            data-upload-id={session.uploadId}
          >
            <div className="media__row">
              <span className="media__state">{describe(session)}</span>
              <span className="media__percent">{Math.round(progressOf(session) * 100)}%</span>
            </div>
            <div className="media__bar">
              <div
                className="media__fill"
                data-progress={Math.round(progressOf(session) * 100)}
                style={{ width: `${Math.round(progressOf(session) * 100)}%` }}
              />
            </div>
            {session.error && <div className="media__error">{session.error}</div>}
            {(session.state === 'interrupted' || session.state === 'failed') && (
              <button
                type="button"
                className="media__resume"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void manager?.resume(session.uploadId)}
              >
                Resume
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function describe(session: UploadSession): string {
  switch (session.state) {
    case 'idle':
    case 'selected':
      return 'ready';
    case 'chunking':
      return 'preparing…';
    case 'uploading':
      return 'uploading…';
    case 'interrupted':
      return 'interrupted — will resume where it stopped';
    case 'resuming':
      return 'resuming…';
    case 'finalizing':
      return 'finishing…';
    case 'complete':
      return 'uploaded';
    case 'failed':
      return 'failed';
  }
}
