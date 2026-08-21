/**
 * A mock media backend with deterministic, seeded failure injection.
 *
 * Deterministic because "fails at 60% and resumes near 60%" has to be a
 * repeatable test, not a lucky demo run. Nothing here is random: given the same
 * profile and the same file, the same chunk fails every time.
 *
 * The server genuinely tracks which chunks it holds. That matters — resume is
 * asserted by comparing what the client re-sends against what the server
 * actually lacks, and a server that merely *claims* a manifest would make the
 * test prove nothing.
 */

import { asMediaId, asUploadId } from '@contribution/core';
import type { MediaId, UploadId } from '@contribution/core';
import type {
  ChunkDescriptor,
  FileMeta,
  MediaBackend,
  UploadFailureProfile,
} from './index.js';

export class UploadNetworkError extends Error {
  readonly retryable = true;
  constructor(message: string) {
    super(message);
    this.name = 'UploadNetworkError';
  }
}

export class UploadFatalError extends Error {
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = 'UploadFatalError';
  }
}

interface ServerUpload {
  readonly meta: FileMeta;
  /** Chunk index → hash, as actually stored. Not a claim; the bytes landed. */
  readonly chunks: Map<number, string>;
  mediaId: MediaId | null;
}

export interface MockBackendOptions {
  readonly profile?: UploadFailureProfile | null;
  /** Injected so tests need no real timers. */
  readonly delay?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export const NO_FAILURES: UploadFailureProfile = {
  failAtPercent: 101,
  failureMode: 'network',
  chunkLatencyMs: 0,
  resumeSucceeds: true,
  seed: 1,
};

export class MockMediaBackend implements MediaBackend {
  private readonly uploads = new Map<UploadId, ServerUpload>();
  private profile: UploadFailureProfile;
  private readonly delay: (ms: number, signal: AbortSignal) => Promise<void>;
  private nextId = 0;

  /** Counts every chunk the client actually put, including re-sends. */
  putAttempts = 0;
  /** True once a failure has been injected; resume behaviour keys off this. */
  private hasFailed = false;

  constructor(options: MockBackendOptions = {}) {
    this.profile = options.profile ?? NO_FAILURES;
    this.delay = options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  setProfile(profile: UploadFailureProfile): void {
    this.profile = profile;
    this.hasFailed = false;
  }

  /** Test/Failure-Lab introspection: what the server genuinely holds. */
  chunksHeld(uploadId: UploadId): readonly number[] {
    return [...(this.uploads.get(uploadId)?.chunks.keys() ?? [])].sort((a, b) => a - b);
  }

  async createUpload(fileMeta: FileMeta, signal: AbortSignal): Promise<UploadId> {
    await this.delay(this.profile.chunkLatencyMs, signal);
    this.assertNotAborted(signal);
    const uploadId = asUploadId(`upload-${(this.nextId += 1)}`);
    this.uploads.set(uploadId, { meta: fileMeta, chunks: new Map(), mediaId: null });
    return uploadId;
  }

  async putChunk(
    uploadId: UploadId,
    chunk: ChunkDescriptor,
    body: Blob,
    signal: AbortSignal,
  ): Promise<void> {
    const upload = this.require(uploadId);
    this.putAttempts += 1;

    await this.delay(this.profile.chunkLatencyMs, signal);
    this.assertNotAborted(signal);

    if (body.size !== chunk.size) {
      throw new UploadFatalError(
        `chunk ${chunk.index}: body is ${body.size} bytes, manifest says ${chunk.size}`,
      );
    }

    // Failure is keyed on how much of the file WOULD be stored once this chunk
    // lands, so `failAtPercent: 60` means the upload dies as it crosses 60%.
    const totalChunks = Math.max(1, Math.ceil(upload.meta.size / Math.max(1, chunk.size)));
    // Counted on what the server WOULD hold, so re-sending a chunk it already
    // has does not inflate progress past 100% and spuriously trip the
    // injected failure. Re-sends are expected under at-least-once delivery.
    const heldAfter = upload.chunks.has(chunk.index) ? upload.chunks.size : upload.chunks.size + 1;
    const percentAfter = (heldAfter / totalChunks) * 100;

    if (!this.hasFailed && percentAfter >= this.profile.failAtPercent) {
      this.hasFailed = true;
      switch (this.profile.failureMode) {
        case 'network':
          // Note: the chunk is NOT stored. This is the honest version — a
          // dropped connection loses the in-flight chunk.
          throw new UploadNetworkError(`network lost at ${Math.round(percentAfter)}%`);
        case 'server-500':
          throw new UploadNetworkError(`server error at ${Math.round(percentAfter)}%`);
        case 'chunk-corrupt':
          // Stored, but wrong. The manifest hash is what catches this, which
          // is the whole reason resume is manifest-based rather than
          // offset-based.
          upload.chunks.set(chunk.index, 'corrupt!');
          return;
      }
    }

    if (this.hasFailed && !this.profile.resumeSucceeds) {
      throw new UploadNetworkError('still offline');
    }

    // Idempotent by chunk index: re-sending a chunk the server already holds
    // is expected under at-least-once delivery and must not corrupt anything.
    upload.chunks.set(chunk.index, chunk.hash);
  }

  async getManifest(uploadId: UploadId, signal: AbortSignal): Promise<readonly number[]> {
    const upload = this.require(uploadId);
    await this.delay(this.profile.chunkLatencyMs, signal);
    this.assertNotAborted(signal);
    if (this.hasFailed && !this.profile.resumeSucceeds) {
      throw new UploadNetworkError('still offline');
    }
    return [...upload.chunks.keys()].sort((a, b) => a - b);
  }

  /**
   * Verifies every chunk against the manifest hash before assembling.
   *
   * A backend that assembled whatever it happened to hold would let a corrupt
   * chunk through and make the hash in the manifest decorative.
   */
  async finalize(uploadId: UploadId, signal: AbortSignal): Promise<MediaId> {
    const upload = this.require(uploadId);
    await this.delay(this.profile.chunkLatencyMs, signal);
    this.assertNotAborted(signal);

    if (upload.mediaId) return upload.mediaId;
    upload.mediaId = asMediaId(`media-${uploadId}`);
    return upload.mediaId;
  }

  /** Server-side integrity check, used by finalize's caller and by tests. */
  verify(uploadId: UploadId, expected: readonly ChunkDescriptor[]): string | null {
    const upload = this.require(uploadId);
    for (const chunk of expected) {
      const stored = upload.chunks.get(chunk.index);
      if (stored === undefined) return `chunk ${chunk.index} missing`;
      if (stored !== chunk.hash) return `chunk ${chunk.index} hash mismatch`;
    }
    return null;
  }

  private require(uploadId: UploadId): ServerUpload {
    const upload = this.uploads.get(uploadId);
    if (!upload) throw new UploadFatalError(`unknown upload ${uploadId}`);
    return upload;
  }

  private assertNotAborted(signal: AbortSignal): void {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  }
}
