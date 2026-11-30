import { deploymentState } from '@ericminassian/platform/e2e';
import { defineConfig, devices } from '@playwright/test';

// Browser tests (`pnpm test:e2e`). CI runs them with BASE_URL set: against each
// PR's preview, and against production after each deploy. Without BASE_URL they
// run against `plat dev`, started here unless it's already running.
const baseURL = process.env.BASE_URL ?? `http://localhost:${process.env.PLAT_DEV_PORT ?? 3000}`;

export default defineConfig({
  testDir: 'e2e',
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  use: {
    // In CI, the platform's pin for the deployment under test (a cookie on its host), so the
    // tests run on the new build before the public route reaches every edge.
    storageState: deploymentState(),
    baseURL,
    // CI uploads test-results/ (traces included) when a run fails.
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        // The globe is WebGL; CI runners have no GPU, so use Chromium's software renderer.
        launchOptions: {
          args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
        },
      },
    },
  ],
  webServer: process.env.BASE_URL
    ? undefined
    : {
        command: 'pnpm dev',
        url: baseURL,
        reuseExistingServer: true,
        timeout: 120_000,
        // `plat dev` stops the emulator and its other children on SIGTERM.
        gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
      },
});
