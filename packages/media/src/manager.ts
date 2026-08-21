/**
 * The upload manager: drives the state machine against a backend.
 *
 * Two rules shape everything here.
 *
 * 1. **Upload state is not document state.** Nothing in this file produces an
 *    operation. The document gets one mutation, at the end, when the media is
 *    durable and has a real `mediaId`. Progress ticks touch only this store.
 *    If progress lived in the document, every tick would be an undo entry, an
 *    oplog append, and a sync payload — and undo would step backwards through
 *    upload progress.
 *
 * 2. **Resume sends the difference, not the whole file.** On reconnect the
 *    manager asks the server which chunk indices it holds and uploads only
 *    what is missing. "Resumes near 60%" is a consequence of that, not an
 *    animation.
 */

import type { DraftId, MediaId, UploadId } from '@contribution/core';
import { MAX_CONCURRENT_CHUNKS } from './index.js';
import type {
  ChunkHasher,
  ChunkManifest,
  MediaBackend,
  UploadEvent,
  UploadSession,
  UploadState,
} from './index.js';
import { uploadTransition } from './machine.js';
import { UploadFatalError } from './backend.js';

/** Progress notifications are throttled: the UI cannot use 60Hz, and waking
 *  React on every chunk ack would put upload work on the render path. */
export const PROGRESS_THROTTLE_MS = 100;

export interface UploadManagerOptions {
  readonly backend: MediaBackend;
  readonly hasher: ChunkHasher;
  readonly draftId: DraftId;
  readonly chunkSize: number;
  readonly maxConcurrent?: number;
  readonly onError?: (error: unknown) => void;
  /** Called once, when the upload completes and the document may reference it. */
  readonly onComplete?: (uploadId: UploadId, mediaId: MediaId) => void;
}

interface InternalSession extends UploadSession {
  readonly file: File;
  readonly serverId: UploadId | null;
}

export class UploadManager {
  private readonly options: UploadManagerOptions;
  private readonly listeners = new Set<(sessions: ReadonlyMap<UploadId, UploadSession>) => void>();
  private readonly store = new Map<UploadId, InternalSession>();
  private readonly controllers = new Map<UploadId, AbortController>();
  private localIds = 0;
  private disposed = false;

  constructor(options: UploadManagerOptions) {
    this.options = options;
  }

  get sessions(): ReadonlyMap<UploadId, UploadSession> {
    return this.store;
  }

  subscribe(listener: (sessions: ReadonlyMap<UploadId, UploadSession>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Attaches a file. Returns immediately with a local id so the caller can
   * render a preview — no hashing, no network, nothing that blocks input.
   */
  select(file: File): UploadId {
    const uploadId = `local-${(this.localIds += 1)}` as UploadId;
    this.store.set(uploadId, {
      uploadId,
      draftId: this.options.draftId,
      state: 'idle',
      manifest: [],
      uploadedChunks: new Set(),
      mediaId: null,
      error: null,
      file,
      serverId: null,
    });
    this.dispatch(uploadId, { type: 'select', file });
    return uploadId;
  }

  /** Pure state transition plus notification. The only way state changes. */
  dispatch(uploadId: UploadId, event: UploadEvent): void {
    const session = this.store.get(uploadId);
    if (!session || this.disposed) return;

    const next = uploadTransition(session.state, event);
    const patched = this.applyEventData(session, event, next);
    if (patched === session) return;

    this.store.set(uploadId, patched);
    this.notify();
  }

  /** Starts hashing and uploading. Safe to call again after a failure. */
  async start(uploadId: UploadId): Promise<void> {
    const session = this.store.get(uploadId);
    if (!session) return;

    this.dispatch(uploadId, { type: 'beginUpload' });
    const controller = new AbortController();
    this.controllers.get(uploadId)?.abort();
    this.controllers.set(uploadId, controller);

    try {
      const manifest = await this.options.hasher.hash(
        session.file,
        this.options.chunkSize,
        controller.signal,
      );
      this.dispatch(uploadId, { type: 'chunked', manifest });

      const serverId = await this.options.backend.createUpload(
        {
          name: session.file.name,
          size: session.file.size,
          mimeType: session.file.type,
        },
        controller.signal,
      );
      this.setServerId(uploadId, serverId);

      await this.pump(uploadId, controller.signal);
    } catch (error) {
      this.handleError(uploadId, error);
    }
  }

  /**
   * Resume after an interruption.
   *
   * Asks the server what it holds FIRST, then sends only the difference. This
   * is the whole point of a manifest-based design: a byte-offset resume would
   * have to trust a position that a partial write or an out-of-order delivery
   * may have invalidated.
   */
  async resume(uploadId: UploadId): Promise<void> {
    const session = this.store.get(uploadId);
    if (!session?.serverId) return;

    this.dispatch(uploadId, { type: 'reconnect' });
    const controller = new AbortController();
    this.controllers.get(uploadId)?.abort();
    this.controllers.set(uploadId, controller);

    try {
      const held = await this.options.backend.getManifest(session.serverId, controller.signal);
      this.dispatch(uploadId, { type: 'serverManifest', haveChunks: held });
      await this.pump(uploadId, controller.signal);
    } catch (error) {
      this.handleError(uploadId, error);
    }
  }

  cancel(uploadId: UploadId): void {
    this.controllers.get(uploadId)?.abort();
    this.controllers.delete(uploadId);
    this.dispatch(uploadId, { type: 'cancel' });
    this.store.delete(uploadId);
    this.notify();
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    this.listeners.clear();
  }

  // -------------------------------------------------------------------------

  /** Uploads every chunk the server does not already hold, bounded. */
  private async pump(uploadId: UploadId, signal: AbortSignal): Promise<void> {
    const limit = this.options.maxConcurrent ?? MAX_CONCURRENT_CHUNKS;

    for (;;) {
      const session = this.store.get(uploadId);
      if (!session?.serverId || signal.aborted) return;
      if (session.state !== 'uploading') return;

      const pending = session.manifest.filter(
        (chunk) => !session.uploadedChunks.has(chunk.index),
      );
      if (pending.length === 0) break;

      const batch = pending.slice(0, limit);
      // Bounded parallelism: enough to saturate a connection, not enough to
      // starve the sync queue competing for the same sockets.
      const results = await Promise.allSettled(
        batch.map(async (chunk) => {
          const body = session.file.slice(chunk.offset, chunk.offset + chunk.size);
          await this.options.backend.putChunk(session.serverId!, chunk, body, signal);
          this.dispatch(uploadId, { type: 'chunkAcked', index: chunk.index });
        }),
      );

      const failure = results.find((result) => result.status === 'rejected');
      if (failure && failure.status === 'rejected') {
        this.handleError(uploadId, failure.reason);
        return;
      }
    }

    const session = this.store.get(uploadId);
    if (!session?.serverId) return;

    this.dispatch(uploadId, { type: 'allChunksAcked' });
    try {
      const mediaId = await this.options.backend.finalize(session.serverId, signal);
      this.dispatch(uploadId, { type: 'finalized', mediaId });
      this.options.onComplete?.(uploadId, mediaId);
    } catch (error) {
      this.handleError(uploadId, error);
    }
  }

  /**
   * A retryable error interrupts; an unrecoverable one fails.
   *
   * The distinction is the difference between "wait and try again" and "this
   * upload cannot proceed without the user doing something", and collapsing
   * them either strands recoverable uploads or retries hopeless ones forever.
   */
  private handleError(uploadId: UploadId, error: unknown): void {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    this.options.onError?.(error);

    const retryable = !(error instanceof UploadFatalError);
    const reason = error instanceof Error ? error.message : String(error);
    this.dispatch(
      uploadId,
      retryable ? { type: 'networkLost' } : { type: 'fatal', reason },
    );
    this.setError(uploadId, reason);
  }

  private applyEventData(
    session: InternalSession,
    event: UploadEvent,
    next: UploadState,
  ): InternalSession {
    switch (event.type) {
      case 'chunked':
        return { ...session, state: next, manifest: event.manifest as ChunkManifest };

      case 'chunkAcked': {
        const uploadedChunks = new Set(session.uploadedChunks);
        uploadedChunks.add(event.index);
        return { ...session, state: next, uploadedChunks };
      }

      case 'serverManifest':
        // The server's answer REPLACES the local view rather than merging into
        // it. A chunk the client believed it sent but the server does not hold
        // must be re-sent — trusting the optimistic local set is how a resume
        // silently skips a lost chunk and finalizes a corrupt file.
        return { ...session, state: next, uploadedChunks: new Set(event.haveChunks) };

      case 'finalized':
        return { ...session, state: next, mediaId: event.mediaId, error: null };

      case 'fatal':
        return { ...session, state: next, error: event.reason };

      default:
        return session.state === next ? session : { ...session, state: next };
    }
  }

  private setServerId(uploadId: UploadId, serverId: UploadId): void {
    const session = this.store.get(uploadId);
    if (!session) return;
    this.store.set(uploadId, { ...session, serverId });
  }

  private setError(uploadId: UploadId, error: string): void {
    const session = this.store.get(uploadId);
    if (!session) return;
    this.store.set(uploadId, { ...session, error });
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener(this.store);
  }
}
