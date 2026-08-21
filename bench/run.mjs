/**
 * The benchmark driver.
 *
 * Launches Chromium, drives the real input pipeline with a deterministic action
 * sequence, and writes a report per scenario. It contains no generation logic
 * and no comparison logic — both live in @contribution/perf where they are unit
 * tested. This file is I/O: launch, throttle, type, read, write.
 *
 *   pnpm bench                      default scenarios → bench/results/
 *   pnpm bench --full               the whole matrix from docs/PERFORMANCE.md
 *   pnpm bench --compare            diff against bench/baselines/, exit 1 on regression
 *   pnpm bench --update-baseline    overwrite the committed baseline
 *   pnpm bench --no-panel           run with the metrics panel poll disabled
 *   pnpm bench --scenario <name>    a single scenario by name
 *
 * Why a real browser: methods A and B need rAF and the Event Timing API, and
 * CPU throttling needs CDP. A Node-and-jsdom harness would produce numbers for
 * a rendering pipeline that does not exist.
 */

import { execSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';
import {
  DEFAULT_SCENARIOS,
  FULL_SCENARIOS,
  buildReport,
  captureEnvironment,
  compareRuns,
  formatComparison,
  generateActions,
} from '@contribution/perf';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASELINE_DIR = join(HERE, 'baselines');
const RESULTS_DIR = join(HERE, 'results');
const BASE_URL = process.env['BENCH_URL'] ?? 'http://localhost:5173';

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const valueOf = (flag) => {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
};

/**
 * Warm-up inputs discarded before measuring.
 *
 * The first keystrokes into a fresh page pay for JIT warm-up and lazy DOM
 * work that no steady-state user pays. Including them would make the P99 a
 * measure of startup, and would make it improve whenever the sample count went
 * up — which is the signature of a benchmark measuring itself.
 */
const WARMUP_ACTIONS = 40;

function currentCommit() {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    // Reported as null rather than guessed: an unknown commit is a real fact
    // about the run, and inventing one makes a baseline untraceable.
    return null;
  }
}

function selectScenarios() {
  const all = has('--full') ? FULL_SCENARIOS : DEFAULT_SCENARIOS;
  const only = valueOf('--scenario');
  if (!only) return all;
  const picked = all.filter((scenario) => scenario.name === only);
  if (picked.length === 0) {
    console.error(`no scenario named "${only}". Available:`);
    for (const scenario of all) console.error(`  ${scenario.name}`);
    process.exit(2);
  }
  return picked;
}

async function applyThrottle(client, rate) {
  await client.send('Emulation.setCPUThrottlingRate', { rate });
}

async function runScenario(browser, scenario, { panel }) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const client = await context.newCDPSession(page);

  const failures = [];
  page.on('pageerror', (error) => failures.push(error.message));

  try {
    await page.goto(BASE_URL);
    await page.locator('.composer').waitFor({ timeout: 30_000 });

    const hookPresent = await page.evaluate(() => typeof window.__bench !== 'undefined');
    if (!hookPresent) {
      // Loud, not silent. A missing hook means we would be benchmarking a
      // 2-block starter document and reporting it as 50K chars.
      throw new Error(
        'window.__bench is missing. The bench hook only installs in dev builds — ' +
          'run against `pnpm dev`, not a production preview.',
      );
    }

    if (!panel) await page.evaluate(() => window.__bench.setPanelEnabled(false));

    const seeded = await page.evaluate(
      ([chars, seed]) => window.__bench.seedDocument(chars, seed),
      [scenario.documentChars, scenario.seed],
    );
    if (seeded.chars !== scenario.documentChars) {
      throw new Error(`seeded ${seeded.chars} chars, expected ${scenario.documentChars}`);
    }

    // Caret at the END of the document: the worst case for block lookup, and
    // the case the Milestone 4 numbers were taken at, so the two are comparable.
    await page.click('.composer > *:last-child');
    await page.keyboard.press('End');

    const actions = generateActions(scenario);

    // Warm up BEFORE throttling. Throttling the JIT warm-up would make the
    // throttled runs measure compilation rather than steady-state work.
    //
    // Proportional, not a flat 40: `large-paste` has exactly 40 actions, so a
    // flat warm-up ran the entire workload twice and grew the document to
    // 170K chars before measuring a single sample.
    const warmupCount = Math.min(WARMUP_ACTIONS, Math.floor(actions.length / 4));
    for (const action of actions.slice(0, warmupCount)) {
      await perform(page, action, 0);
    }

    if (scenario.cpuThrottle !== 1) await applyThrottle(client, scenario.cpuThrottle);

    // Reset AFTER warm-up and AFTER throttling, so the recorded distribution
    // contains only steady-state samples under the intended conditions.
    await page.evaluate(() => window.__bench.reset());

    for (const action of actions) {
      await perform(page, action, scenario.intervalMs);
    }

    // Let the last input's post-paint work land before reading.
    await page.waitForTimeout(200);
    const snapshot = await page.evaluate(() => window.__bench.snapshot());

    if (scenario.cpuThrottle !== 1) await applyThrottle(client, 1);

    if (failures.length > 0) {
      throw new Error(`the page threw during the run: ${failures.join('; ')}`);
    }

    // A scenario that recorded nothing must fail the run, not emit NaN into a
    // report. The first version of the paste workload produced exactly this
    // and printed `NaN/NaN` next to eight real rows, which is precisely the
    // kind of number that gets copied into a document.
    if (snapshot.sampleCount === 0) {
      throw new Error(
        `${scenario.name} recorded 0 inputs — the actions did not reach the editor`,
      );
    }

    const environment = captureEnvironment({
      cpuThrottle: scenario.cpuThrottle,
      commit: currentCommit(),
      timestamp: new Date().toISOString(),
      panelEnabled: panel,
    });

    // captureEnvironment reads `navigator` from the Node global by default,
    // where it describes Node rather than the browser under test.
    const browserEnvironment = await page.evaluate(() => ({
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      hardwareConcurrency: navigator.hardwareConcurrency ?? null,
      deviceMemoryGb: navigator.deviceMemory ?? null,
    }));

    return buildReport(scenario.name, snapshot, {
      ...environment,
      ...browserEnvironment,
    });
  } finally {
    await context.close();
  }
}

async function perform(page, action, intervalMs) {
  switch (action.kind) {
    case 'type':
      await page.keyboard.type(action.text, intervalMs ? { delay: intervalMs } : undefined);
      break;
    case 'press':
      await page.keyboard.press(action.key);
      if (intervalMs) await page.waitForTimeout(intervalMs);
      break;
    case 'paste':
      // `insertText` dispatches ONE real beforeinput event, which is what a
      // paste actually is. `document.execCommand` was tried first and silently
      // produced zero inputs, which surfaced as NaN in the report.
      await page.keyboard.insertText(action.text);
      if (intervalMs) await page.waitForTimeout(intervalMs);
      break;
  }
}

function loadBaseline() {
  let files;
  try {
    files = readdirSync(BASELINE_DIR).filter((name) => name.endsWith('.json'));
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  return files.flatMap((name) => {
    const parsed = JSON.parse(readFileSync(join(BASELINE_DIR, name), 'utf8'));
    return Array.isArray(parsed) ? parsed : [parsed];
  });
}

/**
 * Starts a dev server if one is not already listening.
 *
 * `pnpm bench` used to require `pnpm dev` in another terminal, which is a trap:
 * leaving that server running then makes `pnpm e2e` exit non-zero, because
 * Playwright's own `webServer` finds the port occupied. Owning the lifecycle
 * here means one command does one thing and cleans up after itself.
 */
async function ensureServer() {
  const reachable = async () => {
    try {
      const response = await fetch(BASE_URL, { signal: AbortSignal.timeout(1500) });
      return response.ok;
    } catch {
      return false;
    }
  };

  if (await reachable()) {
    console.log('bench: using the dev server already on this port');
    return null;
  }

  console.log('bench: starting a dev server');
  const child = spawn('pnpm dev', { shell: true, stdio: 'ignore' });

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (await reachable()) return child;
  }

  child.kill();
  throw new Error(`dev server did not come up at ${BASE_URL} within 60s`);
}

/**
 * Kills the dev server AND its children.
 *
 * `child.kill()` alone is not enough: the process is spawned through a shell,
 * so it kills the shell and leaves Vite holding the port. The orphan then makes
 * the NEXT `pnpm e2e` exit non-zero, because Playwright's `webServer` finds
 * 5173 occupied — which is the exact trap this whole function exists to close.
 */
function stopServer(child) {
  if (process.platform === 'win32') {
    try {
      execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' });
    } catch {
      // Already gone. Nothing to clean up.
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
}

async function main() {
  const scenarios = selectScenarios();
  const panel = !has('--no-panel');

  console.log(`bench: ${scenarios.length} scenario(s) against ${BASE_URL}`);
  if (!panel) console.log('bench: metrics panel poll DISABLED for this run');

  const server = await ensureServer();
  const browser = await chromium.launch();
  const reports = [];

  try {
    for (const scenario of scenarios) {
      process.stdout.write(`  ${scenario.name} … `);
      const report = await runScenario(browser, scenario, { panel });
      reports.push(report);
      const { applyDuration: a, domPatchDuration: d, inputTaskDuration: t } = report.snapshot;
      console.log(
        `apply p50/p99 ${a.p50.toFixed(2)}/${a.p99.toFixed(2)}  ` +
          `patch ${d.p50.toFixed(2)}/${d.p99.toFixed(2)}  ` +
          `sel ${report.snapshot.selectionDuration.p50.toFixed(2)}/${report.snapshot.selectionDuration.p99.toFixed(2)}  ` +
          `task ${t.p50.toFixed(2)}/${t.p99.toFixed(2)}  ` +
          `(n=${report.snapshot.sampleCount})`,
      );
    }
  } finally {
    await browser.close();
    // Only what we started. A server that was already running belongs to
    // whoever started it.
    if (server) stopServer(server);
  }

  mkdirSync(RESULTS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const resultPath = join(RESULTS_DIR, `${stamp}.json`);
  writeFileSync(resultPath, `${JSON.stringify(reports, null, 2)}\n`);
  console.log(`\nwrote ${resultPath}`);

  if (has('--update-baseline')) {
    mkdirSync(BASELINE_DIR, { recursive: true });
    const target = join(BASELINE_DIR, has('--full') ? 'full.json' : 'default.json');
    writeFileSync(target, `${JSON.stringify(reports, null, 2)}\n`);
    console.log(`updated baseline ${target}`);
    return;
  }

  if (has('--compare')) {
    const baseline = loadBaseline();
    if (!baseline) {
      // Exit 2, not 0. "No baseline" must not look like "no regressions".
      console.error('\nno baseline in bench/baselines/. Run with --update-baseline first.');
      process.exit(2);
    }

    const comparison = compareRuns(baseline, reports);
    console.log(`\n${formatComparison(comparison)}`);

    if (comparison.verdict === 'fail') process.exit(1);
    if (comparison.verdict === 'inconclusive') process.exit(2);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
