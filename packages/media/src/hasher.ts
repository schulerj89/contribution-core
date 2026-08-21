/**
 * Chunk hashing.
 *
 * The manifest — not a byte offset — is what makes resume correct. "Remember
 * byte N and continue" breaks on partial chunk writes, out-of-order delivery,
 * and any server that buffers. Hashing each chunk lets a corrupt or partial
 * chunk be detected and re-sent individually.
 *
 * ## Honest note on the Worker
 *
 * docs/MEDIA-PIPELINE.md says hashing runs in a Web Worker, because hashing a
 * large file on the main thread blocks input for hundreds of milliseconds —
 * exactly the failure this architecture exists to prevent.
 *
 * `WorkerChunkHasher` (below) does that; `InlineChunkHasher` does not and is
 * used by the unit tests, where a Worker is unavailable and the files are
 * kilobytes.
 *
 * The two are kept as SEPARATE named classes rather than one "hasher" that
 * silently picks an implementation, because a silent fallback to main-thread
 * hashing is precisely the bug worth catching: it would look fine on every
 * small test file and freeze the editor on a real one.
 */

import { CHUNK_SIZE_BYTES } from './index.js';
import type { ChunkDescriptor, ChunkHasher, ChunkManifest } from './index.js';


/**
 * The worker protocol.
 *
 * Defined here, but the worker ENTRY POINT lives in the app: `new URL(...,
 * import.meta.url)` needs a path the bundler can resolve statically, and a
 * bare package specifier is not one. Shipping the entry from this package
 * silently broke the whole app build rather than just the upload, which is why
 * the split is where it is.
 */
export interface HashRequest {
  readonly id: number;
  readonly file: File;
  readonly chunkSize: number;
}

export type HashResponse =
  | { readonly id: number; readonly ok: true; readonly manifest: readonly ChunkDescriptor[] }
  | { readonly id: number; readonly ok: false; readonly error: string };

/**
 * FNV-1a over the chunk bytes.
 *
 * Not a cryptographic hash and not claimed to be one: this detects accidental
 * corruption and identifies chunks, it does not defend against a hostile
 * server. A real implementation would use SHA-256 via SubtleCrypto. FNV-1a is
 * chosen here for the same reason as in intent derivation — it is trivially
 * reimplementable in Swift and Kotlin, so the conformance fixture can be
 * checked on every platform without pulling in a crypto dependency.
 */
export function hashBytes(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i]!;
    // >>> 0 keeps this in uint32 after the multiply overflows into a double.
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Splits a file into fixed-size chunks. Pure given a byte length. */
export function planChunks(
  totalBytes: number,
  chunkSize: number = CHUNK_SIZE_BYTES,
): readonly { index: number; offset: number; size: number }[] {
  if (chunkSize <= 0) throw new RangeError('chunkSize must be positive');
  const out: { index: number; offset: number; size: number }[] = [];
  for (let offset = 0, index = 0; offset < totalBytes; offset += chunkSize, index += 1) {
    out.push({ index, offset, size: Math.min(chunkSize, totalBytes - offset) });
  }
  return out;
}

/** Hashes on the calling thread. Correct, and wrong for large files. */
export class InlineChunkHasher implements ChunkHasher {
  constructor(private readonly chunkSize: number = CHUNK_SIZE_BYTES) {}

  async hash(file: File, chunkSize: number, signal: AbortSignal): Promise<ChunkManifest> {
    const size = chunkSize > 0 ? chunkSize : this.chunkSize;
    const buffer = new Uint8Array(await file.arrayBuffer());
    const manifest: ChunkDescriptor[] = [];

    for (const chunk of planChunks(buffer.byteLength, size)) {
      // Checked per chunk, not once up front: hashing a large file is exactly
      // the operation a user is most likely to cancel partway through.
      if (signal.aborted) throw new DOMException('hashing aborted', 'AbortError');
      manifest.push({
        ...chunk,
        hash: hashBytes(buffer.subarray(chunk.offset, chunk.offset + chunk.size)),
      });
    }
    return manifest;
  }
}

/**
 * Hashes in a Worker. The correct choice for anything user-sized.
 *
 * Takes a factory rather than constructing the Worker itself: the URL form
 * (`new Worker(new URL('./hash-worker.js', import.meta.url), { type: 'module' })`)
 * is bundler-specific, and baking it in here would make this package
 * unimportable anywhere that resolves workers differently.
 */
export class WorkerChunkHasher implements ChunkHasher {
  private worker: Worker | null = null;
  private nextId = 0;

  constructor(
    private readonly createWorker: () => Worker,
    private readonly chunkSize: number = CHUNK_SIZE_BYTES,
  ) {}

  hash(file: File, chunkSize: number, signal: AbortSignal): Promise<ChunkManifest> {
    const size = chunkSize > 0 ? chunkSize : this.chunkSize;
    const worker = (this.worker ??= this.createWorker());
    const id = (this.nextId += 1);

    return new Promise<ChunkManifest>((resolve, reject) => {
      const onMessage = (event: MessageEvent<HashResponse>) => {
        // Ignore responses for other in-flight requests on the shared worker.
        if (event.data.id !== id) return;
        cleanup();
        if (event.data.ok) resolve(event.data.manifest);
        else reject(new Error(event.data.error));
      };
      const onError = (event: ErrorEvent) => {
        cleanup();
        reject(new Error(event.message || 'hash worker failed'));
      };
      const onAbort = () => {
        cleanup();
        reject(new DOMException('hashing aborted', 'AbortError'));
      };
      const cleanup = () => {
        worker.removeEventListener('message', onMessage as EventListener);
        worker.removeEventListener('error', onError as EventListener);
        signal.removeEventListener('abort', onAbort);
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      worker.addEventListener('message', onMessage as EventListener);
      worker.addEventListener('error', onError as EventListener);
      signal.addEventListener('abort', onAbort);
      worker.postMessage({ id, file, chunkSize: size } satisfies HashRequest);
    });
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
  }
}
