/**
 * Benchmark scenarios: the matrix, and deterministic input generation.
 *
 * Pure and seeded, with no clock and no I/O, for one reason: **a benchmark that
 * varies its own input cannot detect a 10% regression.** If run N types
 * different characters in a different order than run N-1, the difference
 * between them is the input, not the code. Everything here is reproducible from
 * `(workload, seed, samples)` alone.
 *
 * The Playwright driver in bench/run.mjs executes these actions. It contains no
 * generation logic of its own, so the thing under test is the same on every
 * machine and the interesting logic stays unit-testable without a browser.
 */

/** One thing the driver does to the editor. Deliberately narrow: every action
 *  must be executable through a real input pipeline, not a model API call. */
export type BenchAction =
  | { readonly kind: 'type'; readonly text: string }
  | { readonly kind: 'press'; readonly key: string }
  /** Measured actions are the ones whose latency counts toward the report. */
  | { readonly kind: 'paste'; readonly text: string };

export type WorkloadKind =
  | 'steady-typing'
  | 'burst-insert'
  | 'large-paste'
  | 'formatting-burst'
  | 'undo-redo-burst'
  | 'delete-heavy';

export interface BenchScenario {
  readonly name: string;
  readonly workload: WorkloadKind;
  /** Document size to seed BEFORE measuring. Block count follows from it. */
  readonly documentChars: number;
  /** Measured inputs. Not wall-clock: a slower machine runs longer, not less. */
  readonly samples: number;
  /** 1 means none. Applied via CDP and verified, never merely requested. */
  readonly cpuThrottle: number;
  readonly seed: number;
  /** Delay between actions, in ms. 0 means "as fast as the driver can go". */
  readonly intervalMs: number;
}

/** ~400 chars per block, matching the shape the Milestone 4 runs used
 *  (50K chars / 125 blocks) so old and new numbers describe the same system. */
export const CHARS_PER_BLOCK = 400;

export const blocksFor = (chars: number): number => Math.max(1, Math.ceil(chars / CHARS_PER_BLOCK));

// ---------------------------------------------------------------------------
// PRNG
// ---------------------------------------------------------------------------

/**
 * mulberry32. Chosen because it is ~5 lines, has no dependencies, and is
 * trivially reimplementable — the same reasoning as the FNV-1a hashes
 * elsewhere in this repo. Statistical quality is irrelevant here; only
 * reproducibility is.
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deliberately ASCII, deliberately word-shaped.
 *
 * Typing is dominated by the common case, and a stream of random punctuation
 * would exercise a distribution no user produces. Space frequency matters
 * because it is what creates new words, which is what makes undo coalescing
 * break its runs.
 */
const ALPHABET = 'etaoinshrdlucmfwypvbgkjqxz';

function randomWord(random: () => number, minLen = 2, maxLen = 9): string {
  const length = minLen + Math.floor(random() * (maxLen - minLen + 1));
  let word = '';
  for (let i = 0; i < length; i += 1) {
    word += ALPHABET[Math.floor(random() * ALPHABET.length)];
  }
  return word;
}

/** Deterministic filler for seeding a document to a target size. */
export function generateText(chars: number, seed: number): string {
  const random = mulberry32(seed);
  let out = '';
  while (out.length < chars) out += `${randomWord(random)} `;
  return out.slice(0, chars);
}

// ---------------------------------------------------------------------------
// Action generation
// ---------------------------------------------------------------------------

/**
 * The action sequence for a scenario. Pure: same scenario in, same array out.
 *
 * `samples` counts MEASURED inputs. Workloads that need setup actions (moving
 * the caret, making a selection) emit those too, so the returned array is
 * longer than `samples` — the driver measures the whole run and the collector
 * counts only what the editor actually processed as input.
 */
export function generateActions(scenario: BenchScenario): readonly BenchAction[] {
  const random = mulberry32(scenario.seed);
  const actions: BenchAction[] = [];
  const { samples } = scenario;

  switch (scenario.workload) {
    case 'steady-typing':
      // The base case: one character at a time, the way a person types.
      for (let i = 0; i < samples; i += 1) {
        actions.push({ kind: 'type', text: nextChar(random) });
      }
      return actions;

    case 'burst-insert':
      // Whole words as ONE input event each — what an IME commit or an
      // autocomplete acceptance produces. Emitted as `paste` rather than
      // `type` because `type` means "one keystroke per character": a 6-letter
      // word typed that way is 6 measured inputs, and `samples` would then
      // mean something different for this workload than for every other one.
      for (let i = 0; i < samples; i += 1) {
        actions.push({ kind: 'paste', text: `${randomWord(random)} ` });
      }
      return actions;

    case 'large-paste':
      // Very large inserts. The pathological case for anything that rebuilds a
      // block from scratch, and the likeliest source of a long task.
      //
      // NOTE: this scenario is non-stationary by nature. Each paste adds 2000
      // characters, so a 40-sample run grows a 10K document to 90K while it
      // measures it. That is stated rather than engineered away — you cannot
      // paste two hundred times without changing the document, and a version
      // that reset between pastes would measure a different thing than a user
      // assembling a long post does.
      for (let i = 0; i < samples; i += 1) {
        actions.push({ kind: 'paste', text: generateText(2000, scenario.seed + i) });
      }
      return actions;

    case 'formatting-burst':
      // Select a run and toggle bold. Exercises AddMark/RemoveMark and the
      // span-splitting path, which typing alone never touches.
      for (let i = 0; i < samples; i += 1) {
        const width = 3 + Math.floor(random() * 6);
        for (let k = 0; k < width; k += 1) actions.push({ kind: 'press', key: 'Shift+ArrowLeft' });
        actions.push({ kind: 'press', key: 'Control+b' });
        actions.push({ kind: 'press', key: 'ArrowRight' });
      }
      return actions;

    case 'undo-redo-burst': {
      // Type a run first so there is something to undo. Split in half so
      // `samples` still counts measured inputs: the setup typing is measured
      // too, since it goes through the same instrumented path.
      const half = Math.floor(samples / 2);
      for (let i = 0; i < half; i += 1) actions.push({ kind: 'type', text: nextChar(random) });
      for (let i = 0; i < samples - half; i += 1) {
        actions.push({ kind: 'press', key: i % 2 === 0 ? 'Control+z' : 'Control+y' });
      }
      return actions;
    }

    case 'delete-heavy':
      // Backspace mixed with typing. Deletion coalesces differently from
      // insertion, and merging blocks is the most structural thing a single
      // keystroke can do.
      for (let i = 0; i < samples; i += 1) {
        if (random() < 0.4) actions.push({ kind: 'press', key: 'Backspace' });
        else actions.push({ kind: 'type', text: nextChar(random) });
      }
      return actions;
  }
}

function nextChar(random: () => number): string {
  // ~1 in 6 is a space: roughly English word length, and it is what breaks
  // undo coalescing runs.
  return random() < 0.17 ? ' ' : (ALPHABET[Math.floor(random() * ALPHABET.length)] as string);
}

// ---------------------------------------------------------------------------
// The matrix
// ---------------------------------------------------------------------------

const SIZES = [1_000, 10_000, 50_000, 100_000] as const;
const WORKLOADS: readonly WorkloadKind[] = [
  'steady-typing',
  'burst-insert',
  'large-paste',
  'formatting-burst',
  'undo-redo-burst',
  'delete-heavy',
];

function scenario(
  workload: WorkloadKind,
  documentChars: number,
  cpuThrottle: number,
  overrides: Partial<BenchScenario> = {},
): BenchScenario {
  const sizeLabel = documentChars >= 1000 ? `${documentChars / 1000}k` : `${documentChars}`;
  const throttleLabel = cpuThrottle === 1 ? '' : `-${cpuThrottle}x`;
  return {
    name: `${workload}-${sizeLabel}${throttleLabel}`,
    workload,
    documentChars,
    cpuThrottle,
    samples: 200,
    seed: 0x5eed,
    intervalMs: 8,
    ...overrides,
  };
}

/**
 * The default run: representative, and fast enough that people will actually
 * run it. Four workloads at the sizes where each is interesting, plus one
 * throttled run so the throttling path is exercised on every invocation rather
 * than only under `--full`.
 */
export const DEFAULT_SCENARIOS: readonly BenchScenario[] = [
  scenario('steady-typing', 1_000, 1),
  scenario('steady-typing', 10_000, 1),
  scenario('steady-typing', 50_000, 1),
  scenario('burst-insert', 10_000, 1),
  scenario('large-paste', 10_000, 1, { samples: 40 }),
  scenario('formatting-burst', 10_000, 1, { samples: 60 }),
  scenario('undo-redo-burst', 10_000, 1, { samples: 200 }),
  scenario('delete-heavy', 10_000, 1),
  scenario('steady-typing', 10_000, 4),
];

/** The full matrix from docs/PERFORMANCE.md: sizes x workloads x throttle. */
export const FULL_SCENARIOS: readonly BenchScenario[] = SIZES.flatMap((size) =>
  WORKLOADS.flatMap((workload) =>
    [1, 4].map((throttle) =>
      scenario(workload, size, throttle, {
        samples: workload === 'large-paste' ? 40 : workload === 'formatting-burst' ? 60 : 200,
      }),
    ),
  ),
);
