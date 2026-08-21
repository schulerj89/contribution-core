/**
 * The surface `bench/run.mjs` drives the app through.
 *
 * Installed only in dev builds. The benchmark runs against `pnpm dev`, so that
 * costs nothing — and a global that can replace the user's document has no
 * business existing in a production bundle.
 *
 * Deliberately thin. The driver synthesizes real key events through Playwright
 * rather than calling anything here to produce input: a benchmark that measured
 * a model API instead of the input pipeline would report excellent numbers for
 * a path no keystroke takes.
 */

import { asBlockId, asDocumentId, createDocument, createParagraph } from '@contribution/core';
import { CHARS_PER_BLOCK, blocksFor, generateText } from '@contribution/perf';
import type { MetricsCollector, MetricsSnapshot } from '@contribution/perf';
import type { ContributionEditor } from '@contribution/dom';

export interface BenchHook {
  /** Replaces the document with `chars` of deterministic filler. */
  seedDocument(chars: number, seed: number): { chars: number; blocks: number };
  /** Clears every recorded sample. Called after warm-up, before measuring. */
  reset(): void;
  snapshot(): MetricsSnapshot;
  /**
   * Turns the metrics panel's 500ms poll off.
   *
   * Exists to test a specific hypothesis rather than as a convenience: the
   * panel re-render was a candidate cause for the unexplained ~50ms P99 in
   * Milestone 4, and the only way to rule it in or out is to run with it off.
   */
  setPanelEnabled(enabled: boolean): void;
  panelEnabled(): boolean;
}

let panelEnabled = true;
const panelListeners = new Set<(enabled: boolean) => void>();

/** Subscribed to by the metrics panel so the benchmark can silence it. */
export function onPanelEnabledChange(listener: (enabled: boolean) => void): () => void {
  panelListeners.add(listener);
  return () => panelListeners.delete(listener);
}

export const isPanelEnabled = (): boolean => panelEnabled;

export function installBenchHook(
  editor: ContributionEditor,
  collector: MetricsCollector,
): () => void {
  if (!import.meta.env.DEV) return () => {};

  const hook: BenchHook = {
    seedDocument(chars, seed) {
      const blockCount = blocksFor(chars);
      const text = generateText(chars, seed);
      const blocks = Array.from({ length: blockCount }, (_, index) =>
        createParagraph(
          asBlockId(`bench-${index}`),
          text.slice(index * CHARS_PER_BLOCK, (index + 1) * CHARS_PER_BLOCK),
        ),
      );
      editor.replaceDocument(createDocument(asDocumentId('bench'), blocks));
      // Recorded HERE, not left to the metrics panel's interval: with
      // `--no-panel` the panel never ticks, and the report would claim a
      // 0-char document while measuring a 50K one.
      collector.setDocumentShape({ chars, blocks: blockCount });
      return { chars, blocks: blockCount };
    },

    reset() {
      collector.reset();
    },

    snapshot() {
      return collector.snapshot();
    },

    setPanelEnabled(enabled) {
      panelEnabled = enabled;
      for (const listener of panelListeners) listener(enabled);
    },

    panelEnabled: () => panelEnabled,
  };

  (window as unknown as { __bench?: BenchHook }).__bench = hook;
  return () => {
    delete (window as unknown as { __bench?: BenchHook }).__bench;
  };
}
