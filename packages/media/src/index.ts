/**
 * @contribution/media — resumable chunked upload.
 *
 * Central rule: upload state is NOT document state. The document holds a
 * mediaId; progress lives here. Otherwise every progress tick becomes an undo
 * entry, an oplog append, and a sync payload — and undo would step backwards
 * through upload progress. See docs/MEDIA-PIPELINE.md.
 *
 * Milestone 11 implements this: machine.ts, hasher.ts, backend.ts, manager.ts.
 */

import type { DraftId, MediaId, UploadId } from '@contribution/core';

/** 256KB. Small enough that a failed chunk is cheap to resend, large enough
 *  that per-chunk overhead stays negligible. */
export const CHUNK_SIZE_BYTES = 256 * 1024;

/** Bounded parallelism: enough to saturate a connection, not enough to starve
 *  the sync queue competing for the same sockets. */
export const MAX_CONCURRENT_CHUNKS = 3;

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

export type UploadState =
  | 'idle'
  | 'selected'
  | 'chunking'
  | 'uploading'
  | 'interrupted'
  | 'resuming'
  | 'finalizing'
  | 'complete'
  | 'failed';

export type UploadEvent =
  | { readonly type: 'select'; readonly file: File }
  /**
   * Starts hashing. Added in Milestone 11: the Milestone 1 union had no event
   * that could move `selected` → `chunking`, which made `chunking` an
   * unreachable state. See machine.ts.
   */
  | { readonly type: 'beginUpload' }
  | { readonly type: 'chunked'; readonly manifest: ChunkManifest }
  | { readonly type: 'chunkAcked'; readonly index: number }
  | { readonly type: 'networkLost' }
  | { readonly type: 'reconnect' }
  | { readonly type: 'serverManifest'; readonly haveChunks: readonly number[] }
  | { readonly type: 'allChunksAcked' }
  | { readonly type: 'finalized'; readonly mediaId: MediaId }
  | { readonly type: 'fatal'; readonly reason: string }
  | { readonly type: 'cancel' };

export type UploadTransition = (state: UploadState, event: UploadEvent) => UploadState;

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export interface ChunkDescriptor {
  readonly index: number;
  readonly offset: number;
  readonly size: number;
  readonly hash: string;
}

export type ChunkManifest = readonly ChunkDescriptor[];

/**
 * Resume is manifest-based, not byte-offset-based.
 *
 * "Remember byte N and continue" breaks on partial chunk writes, out-of-order
 * delivery, and any server that buffers. Asking the server which chunk indices
 * it holds and sending the difference survives all three, plus a full client
 * restart — which is why "resumes near 60%" is a property of the design rather
 * than a simulated animation.
 */
export interface UploadSession {
  readonly uploadId: UploadId;
  readonly draftId: DraftId;
  readonly state: UploadState;
  readonly manifest: ChunkManifest;
  readonly uploadedChunks: ReadonlySet<number>;
  readonly mediaId: MediaId | null;
  readonly error: string | null;
}

export const progressOf = (session: UploadSession): number =>
  session.manifest.length === 0 ? 0 : session.uploadedChunks.size / session.manifest.length;

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

export interface MediaBackend {
  createUpload(fileMeta: FileMeta, signal: AbortSignal): Promise<UploadId>;
  putChunk(uploadId: UploadId, chunk: ChunkDescriptor, body: Blob, signal: AbortSignal): Promise<void>;
  /** The resume query: which chunk indices does the server already hold? */
  getManifest(uploadId: UploadId, signal: AbortSignal): Promise<readonly number[]>;
  finalize(uploadId: UploadId, signal: AbortSignal): Promise<MediaId>;
}

export interface FileMeta {
  readonly name: string;
  readonly size: number;
  readonly mimeType: string;
}

/**
 * Hashing runs in a Worker. Hashing a large file on the main thread blocks
 * input for hundreds of milliseconds — precisely the failure this architecture
 * exists to prevent, and an easy one to ship by accident.
 */
export interface ChunkHasher {
  hash(file: File, chunkSize: number, signal: AbortSignal): Promise<ChunkManifest>;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface MediaStore {
  readonly sessions: ReadonlyMap<UploadId, UploadSession>;
  dispatch(uploadId: UploadId, event: UploadEvent): void;
  /** Progress notifications are throttled (~10Hz) — the UI cannot use 60Hz. */
  subscribe(listener: (sessions: ReadonlyMap<UploadId, UploadSession>) => void): () => void;
}

// ---------------------------------------------------------------------------
// Failure Lab
// ---------------------------------------------------------------------------

export * from './machine.js';
export * from './hasher.js';
export * from './backend.js';
export * from './manager.js';

export interface UploadFailureProfile {
  readonly failAtPercent: number;
  readonly failureMode: 'network' | 'server-500' | 'chunk-corrupt';
  readonly chunkLatencyMs: number;
  readonly resumeSucceeds: boolean;
  readonly seed: number;
}
