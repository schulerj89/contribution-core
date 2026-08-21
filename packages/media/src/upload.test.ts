/**
 * P1 — upload state never becomes document state.
 * P2 — resume sends the DIFFERENCE, and is asserted against what the server
 *      genuinely holds rather than what the client believes it sent.
 * P3 — the state machine is total: no (state, event) pair can wedge an upload.
 * P4 — a re-sent chunk is inert; at-least-once delivery must not corrupt.
 * P5 — a corrupt chunk is caught by the manifest hash, not by luck.
 *
 * No real timers and no real network: the backend's latency is injected, so
 * "fails at 60%" is asserted exactly rather than raced against.
 */

import { describe, expect, it, vi } from 'vitest';

import { asDraftId } from '@contribution/core';
import type { UploadId } from '@contribution/core';

import { MockMediaBackend, NO_FAILURES, UploadFatalError } from './backend.js';
import { InlineChunkHasher, hashBytes, planChunks } from './hasher.js';
import { UploadManager } from './manager.js';
import { blocksPublish, uploadTransition } from './machine.js';
import { progressOf } from './index.js';
import type { UploadEvent, UploadFailureProfile, UploadState } from './index.js';

const CHUNK = 64;
const DRAFT = asDraftId('draft-1');

/** A deterministic file: byte i is i % 251, so every chunk hashes differently. */
function makeFile(bytes: number, name = 'photo.png'): File {
  const data = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i += 1) data[i] = i % 251;
  return new File([data], name, { type: 'image/png' });
}

function harness(profile: UploadFailureProfile = NO_FAILURES) {
  const backend = new MockMediaBackend({ profile, delay: async () => {} });
  const errors: unknown[] = [];
  const completed: { uploadId: UploadId; mediaId: string }[] = [];

  const manager = new UploadManager({
    backend,
    hasher: new InlineChunkHasher(CHUNK),
    draftId: DRAFT,
    chunkSize: CHUNK,
    maxConcurrent: 3,
    onError: (error) => errors.push(error),
    onComplete: (uploadId, mediaId) => completed.push({ uploadId, mediaId }),
  });

  return { backend, manager, errors, completed };
}

/** Only ever one upload per harness, so the server id is deterministic. */
const serverIdOf = (_backend: MockMediaBackend): UploadId => 'upload-1' as UploadId;

describe('P3 — the machine is total', () => {
  const STATES: UploadState[] = [
    'idle', 'selected', 'chunking', 'uploading', 'interrupted',
    'resuming', 'finalizing', 'complete', 'failed',
  ];
  const EVENTS: UploadEvent[] = [
    { type: 'select', file: makeFile(8) },
    { type: 'beginUpload' },
    { type: 'chunked', manifest: [] },
    { type: 'chunkAcked', index: 0 },
    { type: 'networkLost' },
    { type: 'reconnect' },
    { type: 'serverManifest', haveChunks: [] },
    { type: 'allChunksAcked' },
    { type: 'finalized', mediaId: 'media-1' as never },
    { type: 'fatal', reason: 'x' },
    { type: 'cancel' },
  ];

  it('every (state, event) pair yields a valid state', () => {
    for (const state of STATES) {
      for (const event of EVENTS) {
        const next = uploadTransition(state, event);
        expect(STATES, `${state} + ${event.type} left the machine`).toContain(next);
      }
    }
  });

  it('a late chunk ack after the network drops cannot wedge the upload', () => {
    // The scenario that motivates totality: an ack arrives for a chunk that
    // was in flight when the connection died.
    expect(uploadTransition('interrupted', { type: 'chunkAcked', index: 3 })).toBe('interrupted');
    expect(uploadTransition('interrupted', { type: 'reconnect' })).toBe('resuming');
  });

  it('a completed upload is not demoted by a duplicate response', () => {
    // The bytes are already durable. Demoting would block publish on work
    // that is finished.
    expect(uploadTransition('complete', { type: 'networkLost' })).toBe('complete');
    expect(uploadTransition('complete', { type: 'fatal', reason: 'late' })).toBe('complete');
    expect(uploadTransition('complete', { type: 'chunkAcked', index: 0 })).toBe('complete');
  });

  it('cancel always reaches idle from a live upload', () => {
    for (const state of STATES.filter((s) => s !== 'complete')) {
      expect(uploadTransition(state, { type: 'cancel' }), `cannot cancel from ${state}`).toBe('idle');
    }
  });

  it('chunking is reachable — the Milestone 1 union could not get there', () => {
    expect(uploadTransition('idle', { type: 'select', file: makeFile(8) })).toBe('selected');
    expect(uploadTransition('selected', { type: 'beginUpload' })).toBe('chunking');
  });

  it('only complete and idle stop blocking publish', () => {
    expect(blocksPublish('complete')).toBe(false);
    expect(blocksPublish('idle')).toBe(false);
    for (const state of ['selected', 'chunking', 'uploading', 'interrupted', 'resuming', 'finalizing', 'failed'] as UploadState[]) {
      expect(blocksPublish(state), `${state} should block publish`).toBe(true);
    }
  });
});

describe('hashing and chunk planning', () => {
  it('splits into fixed chunks with an exact final remainder', () => {
    const plan = planChunks(150, 64);
    expect(plan.map((c) => c.size)).toEqual([64, 64, 22]);
    expect(plan.map((c) => c.offset)).toEqual([0, 64, 128]);
  });

  it('an exact multiple produces no empty trailing chunk', () => {
    expect(planChunks(128, 64).map((c) => c.size)).toEqual([64, 64]);
  });

  it('an empty file produces no chunks', () => {
    expect(planChunks(0, 64)).toEqual([]);
  });

  it('different bytes hash differently, same bytes hash identically', () => {
    expect(hashBytes(new Uint8Array([1, 2, 3]))).toBe(hashBytes(new Uint8Array([1, 2, 3])));
    expect(hashBytes(new Uint8Array([1, 2, 3]))).not.toBe(hashBytes(new Uint8Array([3, 2, 1])));
  });

  it('hashing is abortable partway through a large file', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      new InlineChunkHasher(CHUNK).hash(makeFile(1024), CHUNK, controller.signal),
    ).rejects.toThrow(/abort/i);
  });
});

describe('a clean upload', () => {
  it('uploads every chunk and finalizes with a mediaId', async () => {
    const h = harness();
    const id = h.manager.select(makeFile(CHUNK * 5));
    await h.manager.start(id);

    const session = h.manager.sessions.get(id)!;
    expect(session.state).toBe('complete');
    expect(session.mediaId).toBeTruthy();
    expect(progressOf(session)).toBe(1);
    expect(h.errors).toEqual([]);
  });

  it('the server holds exactly the chunks the manifest describes', async () => {
    const h = harness();
    const id = h.manager.select(makeFile(CHUNK * 5 + 13));
    await h.manager.start(id);

    const session = h.manager.sessions.get(id)!;
    expect(h.backend.chunksHeld(serverIdOf(h.backend))).toEqual([0, 1, 2, 3, 4, 5]);
    // Hashes match too — a server that stored the wrong bytes would fail here.
    expect(h.backend.verify(serverIdOf(h.backend), session.manifest)).toBeNull();
  });

  it('reports completion once, when the media is actually durable', async () => {
    const h = harness();
    const id = h.manager.select(makeFile(CHUNK * 4));
    await h.manager.start(id);
    expect(h.completed).toHaveLength(1);
    expect(h.completed[0]!.mediaId).toBe(h.manager.sessions.get(id)!.mediaId);
  });
});

describe('P2 — fail at 60%, resume near 60%', () => {
  const failAt60: UploadFailureProfile = {
    failAtPercent: 60,
    failureMode: 'network',
    chunkLatencyMs: 0,
    resumeSucceeds: true,
    seed: 1,
  };

  it('interrupts partway through rather than failing outright', async () => {
    const h = harness(failAt60);
    const id = h.manager.select(makeFile(CHUNK * 10));
    await h.manager.start(id);

    const session = h.manager.sessions.get(id)!;
    expect(session.state, 'a recoverable network drop was treated as fatal').toBe('interrupted');

    const progress = progressOf(session);
    expect(progress).toBeGreaterThan(0.4);
    expect(progress).toBeLessThan(0.8);
  });

  it('resumes from the server position, not from zero', async () => {
    const h = harness(failAt60);
    const id = h.manager.select(makeFile(CHUNK * 10));
    await h.manager.start(id);

    const held = h.backend.chunksHeld(serverIdOf(h.backend));
    expect(held.length, 'nothing landed before the failure').toBeGreaterThan(0);

    const attemptsBeforeResume = h.backend.putAttempts;
    const missing = 10 - held.length;

    await h.manager.resume(id);

    expect(h.manager.sessions.get(id)!.state).toBe('complete');
    // THE assertion of this milestone: the number of chunks sent on resume is
    // the number the server lacked. Restarting from zero would send 10.
    expect(
      h.backend.putAttempts - attemptsBeforeResume,
      'resume re-sent chunks the server already had',
    ).toBe(missing);
  });

  it('the resumed file is byte-correct, not merely finished', async () => {
    // "Resumes" is worth nothing if the assembled file is wrong.
    const h = harness(failAt60);
    const id = h.manager.select(makeFile(CHUNK * 10 + 7));
    await h.manager.start(id);
    await h.manager.resume(id);

    const session = h.manager.sessions.get(id)!;
    expect(session.state).toBe('complete');
    expect(h.backend.verify(serverIdOf(h.backend), session.manifest)).toBeNull();
  });

  it('trusts the server manifest over the local optimistic view', async () => {
    // A chunk the client believes it sent but the server does not hold must be
    // re-sent. Merging instead of replacing is how a resume silently skips a
    // lost chunk and finalizes a corrupt file.
    const h = harness(failAt60);
    const id = h.manager.select(makeFile(CHUNK * 10));
    await h.manager.start(id);

    // Claim two chunks the server does not have.
    h.manager.dispatch(id, { type: 'chunkAcked', index: 8 });
    h.manager.dispatch(id, { type: 'chunkAcked', index: 9 });
    expect(h.manager.sessions.get(id)!.uploadedChunks.has(9)).toBe(true);

    await h.manager.resume(id);

    expect(h.manager.sessions.get(id)!.state).toBe('complete');
    expect(h.backend.chunksHeld(serverIdOf(h.backend))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('a resume that fails again returns to interrupted, not to failed', async () => {
    const h = harness(failAt60);
    const id = h.manager.select(makeFile(CHUNK * 10));
    await h.manager.start(id);

    h.backend.setProfile({ ...failAt60, failAtPercent: 0, resumeSucceeds: false });
    await h.manager.resume(id);

    expect(h.manager.sessions.get(id)!.state).toBe('interrupted');
  });
});

describe('P4 — re-sent chunks are inert', () => {
  it('uploading the same chunk twice does not corrupt the file', async () => {
    const h = harness();
    const id = h.manager.select(makeFile(CHUNK * 3));
    await h.manager.start(id);
    const session = h.manager.sessions.get(id)!;

    const controller = new AbortController();
    for (const chunk of session.manifest) {
      const body = makeFile(CHUNK * 3).slice(chunk.offset, chunk.offset + chunk.size);
      await h.backend.putChunk(serverIdOf(h.backend), chunk, body, controller.signal);
    }

    expect(h.backend.chunksHeld(serverIdOf(h.backend))).toEqual([0, 1, 2]);
    expect(h.backend.verify(serverIdOf(h.backend), session.manifest)).toBeNull();
  });

  it('finalizing twice returns the same mediaId', async () => {
    const h = harness();
    const id = h.manager.select(makeFile(CHUNK * 2));
    await h.manager.start(id);
    const first = h.manager.sessions.get(id)!.mediaId;

    const again = await h.backend.finalize(serverIdOf(h.backend), new AbortController().signal);
    expect(again).toBe(first);
  });
});

describe('P5 — corruption is caught by the manifest', () => {
  it('a corrupt chunk fails verification rather than passing silently', async () => {
    const h = harness({
      failAtPercent: 50,
      failureMode: 'chunk-corrupt',
      chunkLatencyMs: 0,
      resumeSucceeds: true,
      seed: 1,
    });
    const id = h.manager.select(makeFile(CHUNK * 4));
    await h.manager.start(id);

    const session = h.manager.sessions.get(id)!;
    // The upload "succeeded" — the server accepted every chunk.
    expect(session.state).toBe('complete');
    // But the bytes are wrong, and the manifest says so. This is the case a
    // byte-offset resume design cannot detect at all.
    expect(
      h.backend.verify(serverIdOf(h.backend), session.manifest),
      'a corrupt chunk passed verification',
    ).toMatch(/hash mismatch/);
  });

  it('a size mismatch is fatal, not retryable — retrying cannot fix it', async () => {
    const h = harness();
    const id = h.manager.select(makeFile(CHUNK * 2));
    await h.manager.start(id);
    const chunk = h.manager.sessions.get(id)!.manifest[0]!;

    await expect(
      h.backend.putChunk(
        serverIdOf(h.backend),
        chunk,
        makeFile(8).slice(0, 8),
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(UploadFatalError);
  });
});

describe('P1 — upload state is not document state', () => {
  it('no chunk progress reaches the document; only completion does', async () => {
    // The manager's ONLY document-facing output is onComplete. If progress
    // ticks produced operations, every one would be an undo entry and an
    // oplog append, and undo would step backwards through upload progress.
    const h = harness();
    const id = h.manager.select(makeFile(CHUNK * 8));

    const notified = vi.fn();
    h.manager.subscribe(notified);
    await h.manager.start(id);

    // Many progress notifications…
    expect(notified.mock.calls.length).toBeGreaterThan(5);
    // …and exactly one document-facing event.
    expect(h.completed).toHaveLength(1);
  });

  it('an interrupted upload still produces nothing for the document', async () => {
    const h = harness({
      failAtPercent: 40,
      failureMode: 'network',
      chunkLatencyMs: 0,
      resumeSucceeds: true,
      seed: 1,
    });
    const id = h.manager.select(makeFile(CHUNK * 10));
    await h.manager.start(id);

    expect(h.manager.sessions.get(id)!.state).toBe('interrupted');
    expect(h.completed, 'an unfinished upload leaked into the document').toHaveLength(0);
  });

  it('cancelling mid-flight removes the session and emits nothing', async () => {
    const h = harness();
    const id = h.manager.select(makeFile(CHUNK * 4));
    h.manager.cancel(id);

    expect(h.manager.sessions.has(id)).toBe(false);
    expect(h.completed).toHaveLength(0);
  });
});
