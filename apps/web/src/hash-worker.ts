/**
 * Worker entry point for chunk hashing.
 *
 * Hashing a real file is hundreds of milliseconds of straight-line CPU. On the
 * main thread that is hundreds of milliseconds of frozen input — the exact
 * failure this architecture exists to prevent, and one that only shows up on
 * files larger than any test fixture.
 *
 * Only the message plumbing lives here. `hashBytes` and `planChunks` come from
 * @contribution/media, so there is one hashing implementation rather than two
 * that can drift. The entry point has to be in the app because worker URL
 * resolution is bundler-specific.
 */
import { hashBytes, planChunks } from '@contribution/media';
import type { HashRequest, HashResponse } from '@contribution/media';

self.addEventListener('message', (event: MessageEvent<HashRequest>) => {
  const { id, file, chunkSize } = event.data;

  void file
    .arrayBuffer()
    .then((buffer) => {
      const bytes = new Uint8Array(buffer);
      const manifest = planChunks(bytes.byteLength, chunkSize).map((chunk) => ({
        ...chunk,
        hash: hashBytes(bytes.subarray(chunk.offset, chunk.offset + chunk.size)),
      }));
      self.postMessage({ id, ok: true, manifest } satisfies HashResponse);
    })
    .catch((error: unknown) => {
      self.postMessage({
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies HashResponse);
    });
});
