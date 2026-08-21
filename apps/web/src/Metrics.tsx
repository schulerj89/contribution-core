import { useEffect, useState } from 'react';
import type { MetricsCollector, MetricsSnapshot, Distribution, Observation } from '@contribution/perf';
import { buildReport, captureEnvironment, serializeReport } from '@contribution/perf';
import { isPanelEnabled, onPanelEnabledChange } from './bench-hook.js';
import type { ContributionEditor } from '@contribution/dom';

/**
 * The measurement readout.
 *
 * Polls on an interval rather than subscribing to the editor: a metrics panel
 * that re-rendered on every keystroke would be its own hot path, and would show
 * up in the numbers it is displaying.
 *
 * This is not the HUD — that is Milestone 8, with the full scenario matrix and
 * baseline comparison. This exists so Milestone 4's claim ("both methods live,
 * JSON export") is something you can see rather than take on trust.
 */
const REFRESH_MS = 500;

export function MetricsPanel({
  collector,
  editor,
}: {
  collector: MetricsCollector | null;
  editor: ContributionEditor | null;
}) {
  const [snapshot, setSnapshot] = useState<MetricsSnapshot | null>(null);

  const [enabled, setEnabled] = useState(isPanelEnabled);
  useEffect(() => onPanelEnabledChange(setEnabled), []);

  useEffect(() => {
    if (!collector || !enabled) return;
    const tick = () => {
      const doc = editor?.getDocument();
      if (doc) {
        // O(document), so it runs here on an interval — never per keystroke.
        let chars = 0;
        for (const block of doc.blocks) {
          if ('spans' in block) for (const span of block.spans) chars += span.text.length;
        }
        collector.setDocumentShape({ chars, blocks: doc.blocks.length });
      }
      setSnapshot(collector.snapshot());
    };
    tick();
    const handle = window.setInterval(tick, REFRESH_MS);
    return () => window.clearInterval(handle);
  }, [collector, editor, enabled]);

  if (!snapshot) return null;

  const methodA = snapshot.inputToPaint['A-raf-postmessage'];
  const methodB = snapshot.inputToPaint['B-event-timing'];

  return (
    <div className="metrics">
      <div className="metrics__row metrics__row--head">
        <span>metric</span>
        <span>p50</span>
        <span>p95</span>
        <span>p99</span>
        <span>max</span>
      </div>

      <MetricRow label="input→paint (A)" observation={methodA} />
      <MetricRow label="input→paint (B)" observation={methodB} />
      <MetricRow label="input task" observation={present(snapshot.inputTaskDuration)} />
      <MetricRow label="apply()" observation={present(snapshot.applyDuration)} />
      <MetricRow label="DOM patch" observation={present(snapshot.domPatchDuration)} />

      <p className="metrics__note">
        <strong>A</strong> — handler start → first task after the next frame. Measures
        neither the user's latency (it misses pre-handler browser time) nor our compute
        (it includes the ~8ms wait for vsync). A relative signal only.{' '}
        <strong>B</strong> — browser-reported input→presentation: the honest quantity, but
        rounded to 8ms. They bracket reality; they are never averaged. Watch{' '}
        <code>input task</code> for what this code actually costs per keystroke —{' '}
        <code>apply()</code> and <code>DOM patch</code> are only part of it; selection
        restore is the largest single piece.
      </p>

      <div className="metrics__facts">
        <Fact label="samples" value={String(snapshot.sampleCount)} />
        {snapshot.droppedSamples > 0 && (
          <Fact label="dropped" value={String(snapshot.droppedSamples)} warn />
        )}
        <Fact label="doc" value={`${snapshot.document.chars}c / ${snapshot.document.blocks}b`} />
        <Fact
          label="long tasks"
          value={
            snapshot.longTasks.available
              ? `${snapshot.longTasks.value!.count} (worst ${snapshot.longTasks.value!.worstMs.toFixed(0)}ms)`
              : 'unavailable'
          }
        />
        <Fact
          label="frames"
          value={`${snapshot.framePacing.dropped} dropped / ${snapshot.framePacing.frames}`}
        />
        <Fact
          label="heap"
          value={
            snapshot.jsHeapBytes.available
              ? `${(snapshot.jsHeapBytes.value! / 1_048_576).toFixed(1)} MB`
              : 'unavailable'
          }
        />
      </div>

      {/*
        preventDefault on mousedown keeps focus in the editor. Without it,
        clicking Reset blurs the composer and the next keystroke goes to the
        button — which is exactly how the first measurement run silently
        recorded nothing.
      */}
      <div className="metrics__actions">
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => exportReport(collector!)}
        >
          Export JSON
        </button>
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => collector!.reset()}
        >
          Reset
        </button>
      </div>
    </div>
  );
}

const present = (distribution: Distribution): Observation<Distribution> =>
  Number.isNaN(distribution.p50)
    ? { available: false, value: null, reason: 'not sampled yet' }
    : { available: true, value: distribution };

function MetricRow({
  label,
  observation,
}: {
  label: string;
  observation: Observation<Distribution>;
}) {
  if (!observation.available) {
    return (
      <div className="metrics__row">
        <span>{label}</span>
        {/* Never a zero here — a zero would read as "measured, and instant". */}
        <span className="metrics__unavailable" title={observation.reason}>
          {observation.reason ?? 'unavailable'}
        </span>
      </div>
    );
  }
  const d = observation.value!;
  return (
    <div className="metrics__row">
      <span>{label}</span>
      <span>{d.p50.toFixed(2)}</span>
      <span>{d.p95.toFixed(2)}</span>
      <span>{d.p99.toFixed(2)}</span>
      <span>{d.max.toFixed(2)}</span>
    </div>
  );
}

function Fact({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <span className={warn ? 'metrics__fact metrics__fact--warn' : 'metrics__fact'}>
      {label} <b>{value}</b>
    </span>
  );
}

function exportReport(collector: MetricsCollector): void {
  const report = buildReport(
    'manual-session',
    collector.snapshot(),
    // Timestamp is passed in rather than read inside perf, so a report is
    // reproducible and the package needs no clock.
    captureEnvironment({ timestamp: new Date().toISOString(), commit: null }),
  );
  const blob = new Blob([serializeReport(report)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'contribution-metrics.json';
  link.click();
  URL.revokeObjectURL(url);
}
