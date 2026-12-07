import { chromium, test as playwright } from '@playwright/test';
import { launchLightpandaBrowser } from '../../scripts/lightpanda-browser.ts';
import { browserMode, launchRustBrowser, withBrowser } from '../../scripts/rust-browser.ts';

export { expect, type Page } from '@playwright/test';

// Chromium's stock fixtures remain unchanged unless an alternative is explicit.
// Both alternatives execute the same tests; neither silently falls back.
const mode = browserMode(process.env.VAULTFLARE_BROWSER);
export const test =
  mode === 'chromium'
    ? playwright
    : playwright.extend({
        browser: [
          async ({ browserName }, use) => {
            if (browserName !== 'chromium') throw new Error(`${mode} mode requires Chromium CDP.`);
            const launch = mode === 'rust' ? launchRustBrowser : launchLightpandaBrowser;
            await withBrowser(
              launch,
              (endpoint) => chromium.connectOverCDP(endpoint),
              use,
              undefined,
              mode === 'rust' ? 'Rust browser' : 'Lightpanda browser',
            );
          },
          { scope: 'worker' },
        ],
      });
