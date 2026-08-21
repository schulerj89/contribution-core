/**
 * Assembles the GitHub Pages bundle.
 *
 *   dist-pages/
 *     index.html        the landing page (site/, hand-written, no build step)
 *     styles.css
 *     app/              the composer itself, built with a subpath base
 *     .nojekyll
 *
 * The app is deployed rather than screenshotted because it genuinely runs
 * standalone: the sync server, the recommendation provider and the media
 * backend are all in-page mocks, and drafts live in IndexedDB. There is no
 * backend to miss.
 *
 * Deployment is a manual `gh-pages` branch push (see deploy-pages.mjs) rather
 * than a GitHub Actions workflow, because this repository's token lacks the
 * `workflow` scope — `.github/workflows/` is excluded locally and a push
 * containing one is rejected outright.
 */

import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'dist-pages');

/** Repo name decides the Pages subpath. Overridable for a user/org site. */
const BASE = process.env['PAGES_BASE'] ?? '/contribution-core/';

function run(command, options = {}) {
  execSync(command, { cwd: ROOT, stdio: 'inherit', ...options });
}

console.log(`building pages bundle with base ${BASE}`);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

// The app, built to live under <base>app/.
run('pnpm --filter @contribution/web run build', {
  env: { ...process.env, PAGES_BASE: `${BASE}app/` },
});

cpSync(join(ROOT, 'apps/web/dist'), join(OUT, 'app'), { recursive: true });
cpSync(join(ROOT, 'site'), OUT, { recursive: true });

// Without this, GitHub Pages runs the output through Jekyll, which silently
// drops files and directories beginning with an underscore.
writeFileSync(join(OUT, '.nojekyll'), '');

console.log(`\npages bundle ready at ${OUT}`);
console.log('preview locally:  npx serve dist-pages   (or any static server)');
