#!/usr/bin/env node
/**
 * Dependency-direction enforcement.
 *
 * The layering in docs/ARCHITECTURE.md §1 IS the architecture of this
 * prototype. A layering rule that lives only in a document degrades into a
 * suggestion within a quarter, so it is checked here and wired into
 * `pnpm run verify`.
 *
 * Checks:
 *   1. Every @contribution/* import is declared in that package's package.json.
 *   2. The import respects the allowed dependency direction.
 *   3. `core` imports nothing — not even a sibling, not even perf.
 *   4. `core` touches no platform globals (belt and braces; its tsconfig omits
 *      the DOM lib, so this mostly catches a loosened tsconfig).
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');

/** Allowed dependencies per package. Absent from a list means forbidden. */
const ALLOWED = {
  '@contribution/core': [],
  '@contribution/dom': ['@contribution/core'],
  '@contribution/persistence': ['@contribution/core'],
  '@contribution/sync': ['@contribution/core'],
  '@contribution/media': ['@contribution/core'],
  '@contribution/community': ['@contribution/core'],
  '@contribution/perf': ['@contribution/core'],
  // Framework bindings sit one tier ABOVE the adapters: they wrap `dom`'s
  // editor for React the way `web` does for the app. React itself is a peer
  // dependency, so nothing below this line ever sees it.
  '@contribution/react': ['@contribution/core', '@contribution/dom'],
  '@contribution/web': [
    '@contribution/react',
    '@contribution/core',
    '@contribution/dom',
    '@contribution/persistence',
    '@contribution/sync',
    '@contribution/media',
    '@contribution/community',
    '@contribution/perf',
  ],
};

/**
 * Globals that must never appear in `core`. Core owns no clock and no id
 * generator either: both arrive as arguments so that `apply()` stays pure and
 * operation replay stays deterministic (docs/DOCUMENT-MODEL.md).
 */
const CORE_FORBIDDEN_GLOBALS = [
  'document',
  'window',
  'navigator',
  'localStorage',
  'indexedDB',
  'fetch',
  'XMLHttpRequest',
  'setTimeout',
  'setInterval',
  'requestAnimationFrame',
  'requestIdleCallback',
  'Date.now',
  'Math.random',
  'crypto.randomUUID',
];

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx'];

const errors = [];

function walk(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full));
    } else if (SOURCE_EXTENSIONS.some((ext) => entry.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function findPackages() {
  const found = [];
  for (const group of ['packages', 'apps']) {
    const groupDir = join(ROOT, group);
    let entries;
    try {
      entries = readdirSync(groupDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const dir = join(groupDir, entry);
      if (!statSync(dir).isDirectory()) continue;
      try {
        const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        found.push({ dir, name: manifest.name, manifest });
      } catch {
        errors.push(`${group}/${entry}: missing or unreadable package.json`);
      }
    }
  }
  return found;
}

/**
 * Matches static imports, `export … from`, and dynamic `import()`.
 * Deliberately regex-based rather than AST-based: this must stay dependency-free
 * so it can run before install, and the import surface it needs to see is
 * `@contribution/*` specifiers, which are unambiguous.
 */
const IMPORT_RE = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;

const isTestFile = (path) => /\.test\.[cm]?[jt]sx?$/.test(path) || path.includes('/testing/');

function scanImports(file) {
  const source = readFileSync(file, 'utf8');
  const specifiers = new Set();
  for (const match of source.matchAll(IMPORT_RE)) {
    const specifier = match[1];
    if (specifier.startsWith('@contribution/')) {
      // Normalize subpath imports (@contribution/core/foo) to the package name.
      specifiers.add(specifier.split('/').slice(0, 2).join('/'));
    }
  }
  return specifiers;
}

function stripCommentsAndStrings(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``');
}

const packages = findPackages();
const known = new Set(packages.map((p) => p.name));

for (const pkg of packages) {
  const allowed = ALLOWED[pkg.name];
  if (!allowed) {
    errors.push(`${pkg.name}: not listed in ALLOWED — add it to scripts/check-boundaries.mjs`);
    continue;
  }

  const declared = new Set(Object.keys(pkg.manifest.dependencies ?? {}));
  const files = walk(join(pkg.dir, 'src'));

  for (const file of files) {
    const where = relative(ROOT, file).split(sep).join('/');

    for (const specifier of scanImports(file)) {
      if (!known.has(specifier)) {
        errors.push(`${where}: imports unknown workspace package "${specifier}"`);
        continue;
      }
      if (!allowed.includes(specifier)) {
        errors.push(
          `${where}: ${pkg.name} may not depend on ${specifier} ` +
            `(allowed: ${allowed.length ? allowed.join(', ') : 'nothing'})`,
        );
      }
      if (!declared.has(specifier)) {
        errors.push(`${where}: imports ${specifier} but it is not in dependencies`);
      }
    }

    // The platform-global ban applies to code core SHIPS. Test files and
    // generators are excluded from the build (see packages/core/tsconfig.json)
    // and legitimately use node:fs and friends. Import direction is still
    // checked above for every file, including tests.
    if (pkg.name === '@contribution/core' && !isTestFile(where)) {
      const code = stripCommentsAndStrings(readFileSync(file, 'utf8'));
      for (const global of CORE_FORBIDDEN_GLOBALS) {
        const pattern = new RegExp(`(^|[^\\w.$])${global.replace('.', '\\.')}\\b`);
        if (pattern.test(code)) {
          errors.push(
            `${where}: core must not reference "${global}" — ` +
              `core owns no platform, no clock, and no randomness (docs/ARCHITECTURE.md §1)`,
          );
        }
      }
    }
  }

  if (pkg.name === '@contribution/core' && declared.size > 0) {
    errors.push(
      `@contribution/core declares dependencies (${[...declared].join(', ')}) — it must have none`,
    );
  }
}

if (errors.length > 0) {
  console.error('\nBoundary violations:\n');
  for (const error of errors) console.error(`  ✗ ${error}`);
  console.error(`\n${errors.length} violation(s). See docs/ARCHITECTURE.md §1.\n`);
  process.exit(1);
}

console.log(`✓ boundaries ok — ${packages.length} packages, dependency direction intact`);
