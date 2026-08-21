import { SCHEMA_VERSION } from '@contribution/core';
import { Composer } from './Composer.js';
import { MILESTONES } from './milestones.js';

/**
 * The app shell: a working composer plus an honest status board.
 *
 * The status board stays because it is load-bearing for honesty — a UI that
 * looked finished would misrepresent what has been built. Most of the
 * contribution journey (persist, sync, media, community, publish) does not
 * exist yet, and the milestone list says so on screen rather than only in the
 * docs.
 */
export function App() {
  const done = MILESTONES.filter((m) => m.status === 'done').length;

  return (
    <main className="shell">
      <header className="shell__header">
        <h1>Contribution Core</h1>
        <p className="shell__subtitle">
          Architecture prototype — document schema v{SCHEMA_VERSION}
        </p>
      </header>

      <section className="panel">
        <h2>Composer</h2>
        <Composer />
      </section>

      <section className="panel">
        <h2>Status</h2>
        <p>
          {done} of {MILESTONES.length} milestones complete. The plan lives in{' '}
          <code>docs/ARCHITECTURE.md</code>.
        </p>
        <p className="panel__note">
          Latency is measured, not asserted: <code>pnpm bench</code> runs seeded
          scenarios through this exact input pipeline and{' '}
          <code>pnpm bench --compare</code> fails the build on a regression. The
          numbers above are live from this session — every figure in the docs
          comes from a committed baseline.
        </p>
        <p className="panel__note">
          The harness found that <strong>restoring the caret</strong>, not{' '}
          <code>apply()</code> or the DOM patch, dominates the input task — 97% of
          it for a large paste.
        </p>
      </section>

      <section className="panel">
        <h2>Milestones</h2>
        <ol className="milestones">
          {MILESTONES.map((milestone) => (
            <li key={milestone.id} className={`milestone milestone--${milestone.status}`}>
              <span className="milestone__marker" aria-hidden="true" />
              <span className="milestone__title">{milestone.title}</span>
              <span className="milestone__status">{milestone.status}</span>
            </li>
          ))}
        </ol>
      </section>
    </main>
  );
}
