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
import {
  MAX_COALESCED_OPS,
  MAX_UNDO_ENTRIES,
  emptyHistory,
  recordOperation,
  undo,
  undoEntryCount,
} from './history.js';
import { OperationError } from './errors.js';
import { deriveIntent } from './intent-derive.js';
import { validatePolicy } from './policy-validate.js';
import { asDraftId } from './ids.js';
import type { CommunityContributionPolicy, PolicyViolation, PublishContext } from './policy.js';
import type { ContributionIntent } from './intent.js';
import type { ContributionDocument } from './document.js';
import { retryCeiling, syncTransition } from './sync-machine.js';
import type { SyncEvent, SyncState } from './draft.js';
import type { Operation } from './operations.js';
import type { HistoryState } from './history.js';

const FIXTURE_ROOT = fileURLToPath(new URL('../fixtures', import.meta.url));

interface Fixture {
  readonly name: string;
  readonly description: string;
  readonly given: {
    readonly document: unknown;
    /** Intent fixtures. */
    readonly title?: string | null;
    readonly draftId?: string;
    /** Policy fixtures. */
    readonly policy?: CommunityContributionPolicy;
    readonly context?: PublishContext;
  };
  readonly when: { readonly operations: readonly { at: number; op: Operation }[] };
  readonly then: {
    readonly document?: unknown;
    readonly inverse?: readonly Operation[];
    readonly undoEntryCount?: number;
    readonly throws?: string;
    /** Document after undoing every entry — pins inverse replay order. */
    readonly afterUndoAll?: unknown;
    /** (state, event) -> state pairs, including illegal ones. */
    readonly syncTransitions?: readonly {
      from: SyncState;
      event: Record<string, unknown>;
      to: SyncState;
    }[];
    /** Backoff ceiling per attempt, without jitter. */
    readonly retryCeilings?: readonly { attempt: number; ceilingMs: number }[];
    /** Undo bounds — contract values, not local tuning knobs. */
    readonly historyBounds?: { maxCoalescedOps: number; maxUndoEntries: number };
    /** Full derived intent. Every field pinned — a native client that gets
     *  topicTerms in a different order gets different recommendations. */
    readonly intent?: ContributionIntent;
    /** Violations IN ORDER. The order is part of the contract: it decides what
     *  the user is told to fix first. */
    readonly violations?: readonly PolicyViolation[];
    readonly isPublishable?: boolean;
  };
  /** Recorded, intentional divergence. Unknown platforms are ignored. */
  readonly platformOverrides?: Record<string, { then?: Fixture['then']; reason: string }>;
}

/** Assertions this runner understands. A fixture using anything else is a bug,
 *  not a silently-skipped case — see the unknown-key check below. */
const KNOWN_THEN_KEYS = [
  'document',
  'inverse',
  'undoEntryCount',
  'throws',
  'afterUndoAll',
  'syncTransitions',
  'retryCeilings',
  'historyBounds',
  'intent',
  'violations',
  'isPublishable',
];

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
      const expected = deserialize(fixture.then.document);

      // The expectation must ALREADY be in canonical form. `deserialize`
      // normalizes, so without this a fixture could state a non-canonical
      // expectation ([{"he"},{"llo"}] for [{"hello"}]) and pass here while
      // failing a native runner that compares raw JSON.
      expect(
        serialize(expected),
        `${path}: then.document is not in canonical form`,
      ).toEqual(fixture.then.document);

      expect(result.doc).toEqual(expected);
    }

    if (fixture.then.inverse !== undefined) {
      expect(result.lastInverse).toEqual(fixture.then.inverse);
    }

    if (fixture.then.undoEntryCount !== undefined) {
      expect(undoEntryCount(result.history)).toBe(fixture.then.undoEntryCount);
    }

    if (fixture.then.syncTransitions) {
      for (const { from, event, to } of fixture.then.syncTransitions) {
        expect(
          syncTransition(from, event as unknown as SyncEvent),
          `${from} + ${String(event['type'])} should be ${to}`,
        ).toBe(to);
      }
    }

    if (fixture.then.retryCeilings) {
      for (const { attempt, ceilingMs } of fixture.then.retryCeilings) {
        expect(retryCeiling(attempt), `ceiling at attempt ${attempt}`).toBe(ceilingMs);
      }
    }

    if (fixture.then.historyBounds) {
      expect(MAX_COALESCED_OPS).toBe(fixture.then.historyBounds.maxCoalescedOps);
      expect(MAX_UNDO_ENTRIES).toBe(fixture.then.historyBounds.maxUndoEntries);
    }

    if (fixture.then.intent !== undefined) {
      const intent = deriveIntent(
        result.doc,
        asDraftId(fixture.given.draftId ?? 'fixture-draft'),
        fixture.given.title ?? null,
      );
      // toEqual on the whole object, not field-by-field: a new field added
      // without a fixture update should fail loudly, since native clients
      // would not know to produce it.
      expect(intent).toEqual(fixture.then.intent);
    }

    if (fixture.then.violations !== undefined) {
      expect(fixture.given.policy, `${path}: violations need given.policy`).toBeTruthy();
      const violations = validatePolicy(
        result.doc,
        fixture.given.policy!,
        fixture.given.context ?? EMPTY_CONTEXT,
      );
      expect(violations).toEqual(fixture.then.violations);

      if (fixture.then.isPublishable !== undefined) {
        expect(violations.every((v: PolicyViolation) => !v.blocking)).toBe(
          fixture.then.isPublishable,
        );
      }
    }

    if (fixture.then.afterUndoAll !== undefined) {
      expect(undoAll(result.doc, result.history)).toEqual(
        deserialize(fixture.then.afterUndoAll),
      );
    }

    // Asserted for every fixture, not just the round-trip one: any document a
    // fixture produces must survive the wire format.
    expect(deserialize(serialize(result.doc))).toEqual(result.doc);
  });

  it('uses only assertions the runner implements', () => {
    // A fixture asserting something unsupported would otherwise pass by doing
    // nothing — the worst possible outcome for a contract suite.
    for (const { path, fixture } of fixtures) {
      for (const key of Object.keys(fixture.then)) {
        expect(KNOWN_THEN_KEYS, `${path}: unknown assertion "then.${key}"`).toContain(key);
      }
      expect(fixture.platformOverrides, `${path}: platformOverrides is not implemented`).toBeUndefined();
    }
  });
});

const EMPTY_CONTEXT: PublishContext = {
  title: null,
  fieldValues: {},
  incompleteMediaIds: [],
  mediaSizes: {},
};

function undoAll(doc: ContributionDocument, history: HistoryState): ContributionDocument {
  let current = doc;
  let state = history;
  for (;;) {
    const result = undo(current, state);
    if (!result) return current;
    current = result.doc;
    state = result.history;
  }
}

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
