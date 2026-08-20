/**
 * Conformance fixture runner.
 *
 * The fixtures in packages/core/fixtures/ ARE the cross-platform contract. This
 * file is the TypeScript runner for them; a Swift or Kotlin client writes its
 * own ~50-line runner over the same JSON files. When a platform drifts, the
 * failure names the exact case.
 *
 * The runner is deliberately dumb — it only reads JSON and calls the public API.
 * Anything clever here would be behavior a native client could not reproduce.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { apply } from './apply.js';
import { deserialize, serialize } from './serialize.js';
import { emptyHistory, recordOperation, undoEntryCount } from './history.js';
import { OperationError } from './errors.js';
import type { ContributionDocument } from './document.js';
import type { Operation } from './operations.js';
import type { HistoryState } from './history.js';

const FIXTURE_ROOT = fileURLToPath(new URL('../fixtures', import.meta.url));

interface Fixture {
  readonly name: string;
  readonly description: string;
  readonly given: { readonly document: unknown };
  readonly when: { readonly operations: readonly { at: number; op: Operation }[] };
  readonly then: {
    readonly document?: unknown;
    readonly inverse?: readonly Operation[];
    readonly undoEntryCount?: number;
    readonly throws?: string;
  };
}

function loadFixtures(dir: string): { path: string; fixture: Fixture }[] {
  const out: { path: string; fixture: Fixture }[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...loadFixtures(full));
    } else if (entry.endsWith('.json')) {
      out.push({
        path: relative(FIXTURE_ROOT, full).split('\\').join('/'),
        fixture: JSON.parse(readFileSync(full, 'utf8')) as Fixture,
      });
    }
  }
  return out;
}

const fixtures = loadFixtures(FIXTURE_ROOT);

describe('conformance fixtures', () => {
  it('finds fixtures to run', () => {
    // Guards against the runner silently passing because it globbed nothing.
    expect(fixtures.length).toBeGreaterThan(0);
  });

  it.each(fixtures)('$path', ({ path, fixture }) => {
    expect(fixture.name, `${path} must declare a name`).toBe(
      basename(path, '.json'),
    );
    expect(fixture.description, `${path} must explain what it pins down`).toBeTruthy();

    const initial = deserialize(fixture.given.document);

    if (fixture.then.throws) {
      let thrown: unknown;
      try {
        runOperations(initial, fixture.when.operations);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `${path} expected a throw`).toBeInstanceOf(OperationError);
      expect((thrown as OperationError).code).toBe(fixture.then.throws);
      return;
    }

    const result = runOperations(initial, fixture.when.operations);

    if (fixture.then.document !== undefined) {
      expect(result.doc).toEqual(deserialize(fixture.then.document));
    }

    if (fixture.then.inverse !== undefined) {
      expect(result.lastInverse).toEqual(fixture.then.inverse);
    }

    if (fixture.then.undoEntryCount !== undefined) {
      expect(undoEntryCount(result.history)).toBe(fixture.then.undoEntryCount);
    }

    // Asserted for every fixture, not just the round-trip one: any document a
    // fixture produces must survive the wire format.
    expect(deserialize(serialize(result.doc))).toEqual(result.doc);
  });
});

function runOperations(
  initial: ContributionDocument,
  entries: readonly { at: number; op: Operation }[],
): { doc: ContributionDocument; history: HistoryState; lastInverse: readonly Operation[] } {
  let doc = initial;
  let history = emptyHistory;
  let lastInverse: readonly Operation[] = [];

  for (const entry of entries) {
    const applied = apply(doc, entry.op);
    history = recordOperation(history, entry.op, applied.inverse, entry.at);
    doc = applied.doc;
    lastInverse = applied.inverse;
  }

  return { doc, history, lastInverse };
}
