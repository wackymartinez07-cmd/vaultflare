import { defineConfig, devices } from '@playwright/test';
const ci = Boolean(process.env.CI);
export default defineConfig({
  testDir: './tests/browser',
  timeout: ci ? 180000 : 60000,
  expect: { timeout: ci ? 30000 : 5000 },
  maxFailures: ci ? 3 : 0,
  retries: 0,
  fullyParallel: false,
  workers: 1,
  reporter: ci ? 'line' : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {},
    trace: 'off',
    screenshot: 'off',
    video: 'off', // Avoid retaining test credential artifacts by default.
  },
  webServer: {
    command: 'node scripts/browser-server.mjs',
    url: 'http://127.0.0.1:4173',
    timeout: ci ? 90000 : 30000,
    reuseExistingServer: false,
  },
  projects: [
    { name: 'desktop-chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile-chromium', use: { ...devices['Pixel 7'] } },
  ],
});
