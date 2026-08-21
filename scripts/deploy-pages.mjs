/**
 * Publishes dist-pages/ to the `gh-pages` branch.
 *
 * A branch push rather than a GitHub Actions workflow, deliberately: this
 * repository's token lacks the `workflow` scope, so `.github/workflows/` is
 * excluded locally and any push containing one is rejected outright. A manual
 * deploy is also honest about what this is — a prototype showcase, published
 * when there is something new to show, not on every commit.
 *
 *   pnpm pages:deploy            build, commit to gh-pages, push
 *   pnpm pages:deploy --dry-run  everything except the push
 *
 * PUBLISHING IS PUBLIC AND OUTWARD-FACING. This script never runs as a side
 * effect of anything else.
 */

import { execSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'dist-pages');
const WORKTREE = join(ROOT, '.gh-pages-worktree');
const BRANCH = 'gh-pages';

const dryRun = process.argv.includes('--dry-run');

const run = (command, options = {}) =>
  execSync(command, { cwd: ROOT, stdio: 'inherit', ...options });
const capture = (command, options = {}) =>
  execSync(command, { cwd: ROOT, encoding: 'utf8', ...options }).trim();

if (!existsSync(OUT)) {
  console.error('dist-pages/ is missing. Run `pnpm pages:build` first.');
  process.exit(1);
}

const commit = capture('git rev-parse --short HEAD');
const existsRemotely = capture(`git ls-remote --heads origin ${BRANCH}`).length > 0;
// Checked separately: a previous `--dry-run` leaves the branch local-only, and
// treating that as "does not exist" makes the next run try to create an orphan
// branch that is already there.
const existsLocally =
  capture(`git branch --list ${BRANCH}`).length > 0;

// A worktree keeps the deploy entirely out of the working branch: no checkout
// of gh-pages over the top of source, and nothing to clean up if it fails.
rmSync(WORKTREE, { recursive: true, force: true });
run(`git worktree prune`);

if (existsRemotely || existsLocally) {
  if (existsRemotely) run(`git fetch origin ${BRANCH}`);
  run(`git worktree add "${WORKTREE}" ${BRANCH}`);
} else {
  console.log(`creating orphan branch ${BRANCH}`);
  run(`git worktree add --detach "${WORKTREE}"`);
  run(`git checkout --orphan ${BRANCH}`, { cwd: WORKTREE });
}

try {
  // Wipe tracked content so deletions propagate; a stale asset left behind
  // would be served forever.
  run('git rm -rf --quiet . || exit 0', { cwd: WORKTREE, shell: true });
  run(`node -e "require('fs').cpSync(process.argv[1], process.argv[2], {recursive:true})" "${OUT}" "${WORKTREE}"`);

  run('git add -A', { cwd: WORKTREE });

  const dirty = capture('git status --porcelain', { cwd: WORKTREE }).length > 0;
  if (dirty) {
    run(`git commit -q -m "Publish site from ${commit}"`, { cwd: WORKTREE });
  } else {
    console.log('build is identical to the last commit on gh-pages; nothing new to commit');
  }

  if (dryRun) {
    console.log(`\n--dry-run: ${BRANCH} is ready locally, not pushed.`);
  } else {
    // Pushed unconditionally. "Nothing new to COMMIT" is not the same as
    // "already published": a previous --dry-run leaves the branch committed
    // locally and unpushed, and skipping the push there does nothing at all
    // while reporting success.
    run(`git push origin ${BRANCH}`, { cwd: WORKTREE });
    console.log('\npushed.');
  }
} finally {
  run(`git worktree remove "${WORKTREE}" --force`);
  run('git worktree prune');
}
