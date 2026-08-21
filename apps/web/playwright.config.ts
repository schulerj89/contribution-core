import { defineConfig, devices } from '@playwright/test';

/**
 * Set E2E_BASE_URL to run the suite against an already-built bundle instead of
 * the dev server — used to verify the GitHub Pages deploy, where the app is
 * served from a SUBPATH and a production build. Both differ from dev in ways
 * that can break the app (absolute asset URLs, the Worker's import.meta.url)
 * and in no way that any dev-server test would notice.
 */
const externalBaseUrl = process.env['E2E_BASE_URL'];

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 2 : 0,
  reporter: process.env['CI'] ? 'github' : 'list',
  use: {
    baseURL: externalBaseUrl ?? 'http://localhost:5173',
    trace: 'on-first-retry',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  // Nothing to start when pointing at an already-running bundle.
  ...(externalBaseUrl
    ? {}
    : {
        webServer: {
          command: 'pnpm run dev',
          url: 'http://localhost:5173',
          reuseExistingServer: !process.env['CI'],
          timeout: 60_000,
        },
      }),
});
