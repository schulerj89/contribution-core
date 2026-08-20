# Media Pipeline

A mocked, resumable, chunked upload pipeline. The point is the **state machine
and its failure semantics**, not image processing.

## The demo it must support

```
attach media
  → local preview appears immediately, editor stays fully usable
  → upload reaches ~60%
  → network fails
  → editor STILL fully usable, draft still saving
  → network returns
  → upload resumes near 60%, not from 0%
  → publish blocks until upload completes (or user removes the media)
```

## Central decision: upload state is not document state

The document holds a **reference**:

```ts
{ id, type: 'media', mediaId, alt?, caption? }
```

Upload progress, chunk manifest, retry counts, and byte offsets live in the
media store, keyed by `uploadId`.

If progress lived in the document, every tick would be a document mutation → an
undo entry → an oplog append → a sync payload → a subscriber notification. At
60fps for a large file that is thousands of spurious operations describing
something that is not part of the contribution at all. Worse, undo would step
backwards through upload progress.

Separating them is what allows the editor to remain fully responsive while a
200MB video is in flight — which is precisely the moment the demo is testing.

## State machine

```
idle
 └─ select(file)
      ▼
   selected ── generate object-URL preview (immediate, synchronous)
      ▼
   chunking ── split into fixed chunks + hash each      [Web Worker]
      ▼
   uploading(n/N) ──────────────┐
      │  ▲                      │ all chunks acked
      │  │ resume               ▼
      │  │                  finalizing ── server assembles, returns mediaId
      │  │                      ▼
      │  │                  complete
      │  │
      │  └── interrupted ◀── network failure / abort
      │           │
      │           └── reconnect → query server manifest → resume
      │
      └── failed ◀── unrecoverable (4xx, too many retries, file gone)
```

States: `idle | selected | chunking | uploading | interrupted | resuming | finalizing | complete | failed`.
Part of the cross-platform contract.

## Resumability: manifest, not byte offset

The naive design is "remember byte N, resume from N." It breaks on partial chunk
writes, out-of-order delivery, and any server that buffers.

Instead:

1. Split the file into fixed-size chunks (prototype: 256KB).
2. Hash each chunk; the **manifest** is `[{ index, size, hash }]`.
3. Upload chunks independently, with bounded concurrency (prototype: 3).
4. On resume, ask the server `GET /upload/:uploadId/manifest` → which chunk
   indices it already holds → **send only the difference.**

Properties this buys:
- Partial/corrupt chunks are detected by hash and re-sent individually.
- Resume works across a full client restart, because the manifest is persisted
  in IndexedDB alongside the draft.
- "Resumes near 60%" is a consequence of the design, not a simulated animation.

Chunk hashing happens in a **Web Worker**. Hashing a large file on the main
thread would block input for hundreds of milliseconds — the exact failure the
architecture exists to prevent, and an easy one to ship by accident.

## Persistence

The `media` store (see [OFFLINE-SYNC.md](./OFFLINE-SYNC.md)) holds
`{ uploadId, draftId, fileMeta, chunkManifest, uploadedChunks[], status }`.

Caveat stated honestly: the `File`/`Blob` handle itself does not reliably
survive a page reload across browsers. On recovery the upload re-enters
`interrupted` with its manifest intact and asks the user to re-select the file,
at which point the hash manifest confirms it is the same file and resume
proceeds from the server's position. Pretending the blob persists would make the
demo look better and be wrong.

## Publish interaction

Publish requires every referenced `mediaId` to be `complete`. Media in
`uploading` or `interrupted` blocks publish with an explicit, non-modal reason;
`failed` media offers retry or remove. Publishing is the one place where waiting
on the network is correct — the contribution is not real until it is durable —
and that is a deliberate contrast with typing, where waiting never is.

## Failure Lab hooks

```ts
{ failAtPercent: 60, failureMode: 'network' | 'server-500' | 'chunk-corrupt',
  chunkLatencyMs, resumeSucceeds: boolean }
```

Deterministic and seeded, so "fails at 60% and resumes" is a repeatable test
rather than a lucky demo run.
