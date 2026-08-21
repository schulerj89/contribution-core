import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.{ts,tsx}', 'apps/*/src/**/*.test.{ts,tsx}'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      exclude: [
        '**/*.test.ts',
        // Test-only generators; covered by being used, not by being tested.
        '**/testing/**',
        // These two are pure `export *` barrels — nothing to execute.
        //
        // Deliberately listed by path rather than as `**/index.ts`: four
        // packages (community, media, persistence, sync) consist of ONLY an
        // index.ts, so the wildcard removed them from the report entirely
        // instead of showing them honestly at 0%. It also hid live code —
        // `progressOf` in media/src/index.ts.
        'packages/core/src/index.ts',
        'packages/dom/src/index.ts',
      ],
      // No global threshold on purpose. See docs/TESTING.md: coverage measures
      // execution, not assertion — a test can execute a line and still assert
      // nothing, which is exactly how a purity bug survived here once already.
      reporter: ['text', 'html'],
    },
  },
});
