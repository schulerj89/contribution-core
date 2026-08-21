/**
 * Conformance runner for the upload state machine.
 *
 * The fixture IS the contract; this file is just the TypeScript runner for it.
 * A Swift or Kotlin client writes its own ~30-line runner over the same JSON.
 * Deliberately dumb: anything clever here would be behaviour a native client
 * could not reproduce from the fixture alone.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { blocksPublish, uploadTransition } from './machine.js';
import type { UploadEvent, UploadState } from './index.js';

interface MachineFixture {
  readonly name: string;
  readonly description: string;
  readonly transitions: readonly {
    from: UploadState;
    event: string;
    to: UploadState;
    why?: string;
  }[];
  readonly blocksPublish: Readonly<Record<UploadState, boolean>>;
}

const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL('../fixtures/upload-machine.json', import.meta.url)), 'utf8'),
) as MachineFixture;

const ALL_STATES: readonly UploadState[] = [
  'idle', 'selected', 'chunking', 'uploading', 'interrupted',
  'resuming', 'finalizing', 'complete', 'failed',
];

/** Builds a full event from a bare type name. Payloads never affect the
 *  transition — only the type does — so placeholders are safe here. */
function eventFor(type: string): UploadEvent {
  switch (type) {
    case 'select':
      return { type: 'select', file: new File([new Uint8Array(4)], 'f.png') };
    case 'chunked':
      return { type: 'chunked', manifest: [] };
    case 'chunkAcked':
      return { type: 'chunkAcked', index: 0 };
    case 'serverManifest':
      return { type: 'serverManifest', haveChunks: [] };
    case 'finalized':
      return { type: 'finalized', mediaId: 'media-x' as never };
    case 'fatal':
      return { type: 'fatal', reason: 'fixture' };
    default:
      return { type } as UploadEvent;
  }
}

describe('upload machine conformance', () => {
  it('the fixture describes something', () => {
    // Guards against the runner passing because it read an empty list.
    expect(fixture.transitions.length).toBeGreaterThan(20);
    expect(fixture.description).toBeTruthy();
  });

  it.each(fixture.transitions)('$from + $event -> $to', ({ from, event, to }) => {
    expect(uploadTransition(from, eventFor(event))).toBe(to);
  });

  it.each(ALL_STATES)('blocksPublish(%s)', (state) => {
    expect(blocksPublish(state)).toBe(fixture.blocksPublish[state]);
  });

  it('pins every state — a new state cannot be added without a decision', () => {
    // blocksPublish is the question that matters for a new state: does it stop
    // the user publishing? Leaving it unanswered is how a state gets added and
    // silently defaults to "publishable".
    expect(Object.keys(fixture.blocksPublish).sort()).toEqual([...ALL_STATES].sort());
  });

  it('covers every state as a source', () => {
    const covered = new Set(fixture.transitions.map((t) => t.from));
    for (const state of ALL_STATES) {
      expect(covered, `no fixture transition starts from ${state}`).toContain(state);
    }
  });
});
