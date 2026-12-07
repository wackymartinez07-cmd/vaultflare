import { spawn, execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { get } from 'node:https';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { testTls } from './extension-tls.mjs';

export const vault = 'https://127.0.0.1:44990';
export const site = 'https://127.0.0.1:4191';
export const other = 'https://127.0.0.1:4192';
export const password = 'synthetic master passphrase';
export async function harness(run) {
  const tls = await testTls();
  const child = spawn(process.execPath, ['scripts/browser-server.mjs'], {
    env: { ...process.env, VAULTFLARE_FIXTURE_KEY: tls.key, VAULTFLARE_FIXTURE_CERT: tls.cert },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const closed = new Promise((done) => child.once('close', done));
  try {
    const until = Date.now() + 25_000;
    for (;;) {
      const ready = await new Promise((done) => {
        const request = get(`${vault}/api/session`, { ca: tls.pem, timeout: 1000 }, (response) => {
          response.resume();
          done(response.statusCode === 200);
        });
        request.on('timeout', () => request.destroy());
        request.on('error', () => done(false));
      });
      if (ready) break;
      if (Date.now() > until || child.exitCode !== null)
        throw new Error('HTTPS Vaultflare fixture did not start.');
      await new Promise((done) => setTimeout(done, 100));
    }
    const extension = join(tls.folder, 'extension');
    await mkdir(extension);
    execFileSync('unzip', [
      '-q',
      resolve('build/extensions/vaultflare-chromium.zip'),
      '-d',
      extension,
    ]);
    const launch = (display) =>
      chromium.launchPersistentContext(join(tls.folder, 'chromium-profile'), {
        channel: 'chromium',
        env: {
          ...process.env,
          HOME: tls.home,
          ...(display ? { DISPLAY: display, WAYLAND_DISPLAY: '' } : {}),
        },
        headless: !display,
        args: [
          `--disable-extensions-except=${extension}`,
          `--load-extension=${extension}`,
          '--enable-logging=stderr',
          // CI's Xvfb has no hardware GPU. Trim extra renderer processes without changing site isolation.
          ...(process.env.CI ? ['--disable-gpu', '--renderer-process-limit=4'] : []),
          ...(display
            ? ['--ozone-platform=x11', '--window-size=1200,800', '--window-position=0,0']
            : []),
        ],
      });
    await run({ extension, folder: tls.folder, launch });
  } finally {
    child.kill('SIGTERM');
    await closed;
    await tls.clean();
  }
}

export async function setupWeb(page, user = crypto.randomUUID()) {
  await page.context().addCookies([{ name: 'fixture-user', value: user, url: vault }]);
  await page.goto(vault);
  await page.getByLabel('Master password', { exact: true }).fill(password);
  await page.getByLabel('Confirm master password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Set up your vault' }).click();
  await page.getByLabel('I saved my recovery key securely.').check();
  await page.getByRole('button', { name: 'Create my vault' }).click();
  await page.getByRole('heading', { name: 'Your vault', exact: true }).waitFor();
}
