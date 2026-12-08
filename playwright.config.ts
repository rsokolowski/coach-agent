import { defineConfig, devices } from '@playwright/test';

// e2e tests run against the dev compose stack (app on localhost:3000).
// Prerequisites:
//   - `pnpm dev:up` is running (or Playwright will start it via webServer below)
//   - .env.local has AUTH_DEV_LOGIN=true and LLM_MOCK=true
// Run with:
//   pnpm test:e2e          (headless)
//   pnpm test:e2e:headed   (headed; for debugging)
//   pnpm test:e2e:ui       (Playwright's interactive UI mode)

// Overridable so a second checkout (e.g. a worktree) can run e2e against a
// stack on alternate ports while the main dev stack keeps 3000.
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,            // tests share a DB; serialise to avoid surprises
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? 'github' : 'list',

  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
  },

  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],

  // With E2E_BASE_URL the caller points at an already-running alternate-port
  // stack; `pnpm dev:up` would boot the default 3000 stack and never satisfy
  // the override URL, so skip webServer entirely in that case.
  ...(process.env.E2E_BASE_URL
    ? {}
    : {
        webServer: {
          command: 'pnpm dev:up',
          url: `${BASE_URL}/login`,
          timeout: 180_000,
          reuseExistingServer: true,
        },
      }),
});
