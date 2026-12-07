/* global chrome, document */
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { checkUnsupportedOrigins, denialChecks, unlockPopup } from './extension-denials.mjs';
import { testDisplay } from './extension-display.mjs';
import { harness, other, password, setupWeb, site, vault } from './extension-harness.mjs';
import { actionPopup, until } from './extension-popup.mjs';

const unconfigured = 'Confirm your vault origin in Settings.';

const mark = 'synthetic-extension-entry-marker';
const reviewMark = 'synthetic-extension-review-marker';
async function webLogin(page, name, username, origin, secret) {
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill(name);
  await page.getByLabel('Username', { exact: true }).fill(username);
  await page.getByLabel('Password', { exact: true }).fill(secret);
  await page.getByLabel('Website URL', { exact: true }).fill(origin);
  await page.getByLabel('Folder', { exact: true }).fill('Synthetic folder');
  await page.getByLabel('Notes', { exact: true }).fill('Synthetic note to preserve');
  await page.getByRole('button', { name: 'Toggle favorite' }).click();
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Entry saved.');
}
async function toggle(popup, field) {
  await until(
    () =>
      popup.evaluate((field) => {
        const label = Array.from(document.querySelectorAll('label')).find((label) =>
          label.textContent.includes(field),
        );
        const input = label?.querySelector('input');
        if (!input || input.disabled) return false;
        input.click();
        return true;
      }, field),
    `${field} was not available.`,
  );
}
const inline = 'Inline suggestions on this site';
const save = 'Offer to save on this site';
const checkFlag = (popup, field, checked) =>
  until(
    () =>
      popup.evaluate(
        (field, checked) => {
          const input = Array.from(document.querySelectorAll('label'))
            .find((label) => label.textContent.includes(field))
            ?.querySelector('input');
          return input?.checked === checked && !input.disabled;
        },
        field,
        checked,
      ),
    `${field} did not become ${checked ? 'enabled' : 'disabled'}.`,
  );

await testDisplay(async ({ display, allow, input }) =>
  harness(async ({ launch }) => {
    const context = await launch(display);
    context.setDefaultTimeout(7000);
    const consoleMarkers = [mark, reviewMark, password, 'synthetic-ambiguous-password'];
    let loggedPlaintext = false;
    context.on('console', (message) => {
      if (consoleMarkers.some((secret) => message.text().includes(secret))) loggedPlaintext = true;
    });
    let restartCredential;
    try {
      const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
      const web = context.pages()[0];
      await setupWeb(web, 'extension-browser-test');
      await webLogin(web, 'Alice on first site', 'alice-test', site + '/login', mark);
      await webLogin(web, 'Bob on first site', 'bob-test', site, 'synthetic-bob-password');
      await webLogin(web, 'Carol on second site', 'carol-test', other, 'synthetic-carol-password');
      const settings = await context.newPage();
      await settings.goto(new URL('/settings.html', worker.url()).href);
      const originInput = settings.getByLabel('Vault HTTPS origin');
      const confirm = settings.getByRole('button', { name: 'Confirm vault origin' });
      const signIn = settings.getByRole('button', { name: 'Sign in to Vaultflare' });
      const status = settings.getByRole('status');
      for (const saved of [undefined, `${vault}/not-an-origin`, 42]) {
        if (saved !== undefined)
          await worker.evaluate((origin) => chrome.storage.local.set({ origin }), saved);
        await settings.reload();
        await expect(originInput).toHaveValue('');
        await expect(confirm).toBeDisabled();
        await expect(signIn).toBeDisabled();
        const popup = await actionPopup(context, worker, settings);
        await popup.wait(unconfigured);
        assert.doesNotMatch(await popup.text(), /Unlock Vaultflare/);
        assert.equal(
          await popup.evaluate(
            () =>
              [...document.querySelectorAll('button')].find(
                (button) => button.textContent === 'Sign in to Vaultflare',
              )?.disabled,
          ),
          true,
        );
        await popup.close();
      }
      await originInput.fill(vault);
      await confirm.click();
      await allow('deny');
      await expect(status).toHaveText('Host permission was not granted.');
      await expect(signIn).toBeDisabled();
      assert.equal((await worker.evaluate(() => chrome.storage.local.get('origin'))).origin, 42);
      assert.deepEqual((await worker.evaluate(() => chrome.permissions.getAll())).origins, []);
      await confirm.click();
      await allow();
      await expect(status).toContainText(`Connected to ${vault}`);
      const signInTab = context.waitForEvent('page');
      await signIn.click();
      const opened = await signInTab;
      await opened.waitForURL(`${vault}/`);
      await opened.close();

      const alternate = vault.replace('127.0.0.1', 'localhost');
      for (const [next, released] of [
        [alternate, '127.0.0.1'],
        [vault, 'localhost'],
      ]) {
        await originInput.fill(next);
        await confirm.click();
        await allow();
        await expect(status).toContainText(`Connected to ${next}`);
        assert.equal(
          (await worker.evaluate(() => chrome.storage.local.get('origin'))).origin,
          next,
        );
        assert.equal(
          await worker.evaluate(
            (host) => chrome.permissions.contains({ origins: [`https://${host}/*`] }),
            released,
          ),
          false,
        );
      }
      const target = await context.newPage();
      await target.goto(site);
      await web.close();
      await settings.close();
      const user = target.getByLabel('Username', { exact: true });
      const pass = target.getByLabel('Password', { exact: true });
      const menu = target.frameLocator('iframe[title="Vaultflare suggestions"]');
      const offer = target.frameLocator('iframe[title="Vaultflare save review"]');
      await user.click();
      await expect(target.locator('iframe')).toHaveCount(0);
      let popup = await actionPopup(context, worker, target);
      await popup.input('input[type=password]', password);
      await popup.click('Unlock Vaultflare');
      await popup.wait('Alice on first site');
      assert.match(await popup.text(), /Bob on first site/);
      assert.doesNotMatch(await popup.text(), /Carol on second site/);
      await checkFlag(popup, inline, false);
      await checkFlag(popup, save, false);
      await toggle(popup, inline);
      await checkFlag(popup, inline, true);
      await checkFlag(popup, save, false);
      await popup.close();
      await checkUnsupportedOrigins(context, worker);
      await target.reload();
      await user.click();
      const alice = menu.getByRole('button', { name: 'Alice on first site · alice-test' });
      await expect(alice).toBeVisible();
      await expect(menu.getByRole('button', { name: /Bob on first site/ })).toBeVisible();
      await expect(menu.getByText('Carol on second site')).toHaveCount(0);
      await target.bringToFront();
      for (let index = 0; index < 10; index++) {
        if (
          await alice.evaluate((button) => button === document.activeElement && document.hasFocus())
        )
          break;
        await target.keyboard.press('Tab');
      }
      await expect(alice).toBeFocused();
      // Deliver Escape through X11 so Chromium can remove the focused frame during key dispatch.
      input('key', 'Escape');
      await expect(target.locator('iframe')).toHaveCount(0);
      await expect(user).toBeFocused();
      await target.getByRole('heading', { name: 'Synthetic sign-in' }).click();
      await pass.click();
      const window = context.waitForEvent('page');
      await alice.click();
      const approval = await window;
      await expect(approval.getByText(site, { exact: true })).toBeVisible();
      await expect(pass).toHaveValue('');
      await approval.getByRole('button', { name: 'Fill', exact: true }).click();
      await expect(user).toHaveValue('alice-test');
      await expect(pass).toHaveValue(mark);
      assert.equal(target.url(), site + '/');
      popup = await actionPopup(context, worker, target);
      await toggle(popup, inline);
      await checkFlag(popup, inline, false);
      await toggle(popup, save);
      await checkFlag(popup, save, true);
      await popup.close();
      await target.reload();
      await user.fill('alice-reviewed');
      await pass.fill(reviewMark);
      await expect(target.locator('iframe[title="Vaultflare suggestions"]')).toHaveCount(0);
      const captureWindow = context.waitForEvent('page');
      await offer.getByRole('button', { name: 'Review sign-in with Vaultflare' }).click();
      const capture = await captureWindow;
      await expect(capture.getByRole('button', { name: 'Use this form' })).toBeVisible();
      await expect(capture.locator('input[type=password]')).toHaveCount(0);
      await capture.getByRole('button', { name: 'Use this form' }).click();
      await expect(capture.getByLabel('Password', { exact: true })).toHaveValue(reviewMark);
      const mutationBodies = [];
      const onRequest = (request) => {
        if (request.method() === 'PUT' && request.url().startsWith(`${vault}/api/vault/items/`))
          mutationBodies.push(request.postData() ?? '');
      };
      context.on('request', onRequest);
      await capture
        .getByLabel('Save action')
        .selectOption({ label: 'Update Alice on first site · alice-test' });
      await capture.getByRole('button', { name: 'Save update', exact: true }).click();
      await expect(
        capture
          .getByRole('status')
          .filter({ hasText: 'The stored encrypted record was verified.' }),
      ).toBeVisible();
      await capture.close();
      popup = await actionPopup(context, worker, target);
      await popup.click('Generate');
      await popup.click('Generate password');
      await popup.wait('Password generated for this draft.');
      const generated = await popup.evaluate(
        () => document.querySelector('input[type=password]').value,
      );
      assert.equal(generated.length, 20);
      assert.ok((await pass.inputValue()) === reviewMark, 'Generation must not place the password');
      await popup.input('input[required][maxlength="200"]', 'Generated fixture login');
      await popup.click('Save new login');
      await popup.wait('The stored encrypted record was verified.');
      await popup.close();
      context.off('request', onRequest);
      assert.equal(mutationBodies.length, 2);
      assert.ok(
        mutationBodies.every(
          (body) =>
            ![mark, reviewMark, generated, password].some((secret) => body.includes(secret)),
        ),
        'Mutation bodies must not contain synthetic plaintext markers',
      );
      const verify = await context.newPage();
      await verify.goto(vault);
      await verify.getByLabel('Master password or recovery key', { exact: true }).fill(password);
      await verify.getByRole('button', { name: /^Unlock vault/ }).click();
      await verify.getByRole('button', { name: /Alice on first site/ }).click();
      await expect(verify.getByLabel('Username', { exact: true })).toHaveValue('alice-reviewed');
      assert.ok(
        (await verify.getByLabel('Password', { exact: true }).inputValue()) === reviewMark,
        'The web vault must decrypt the reviewed update',
      );
      await expect(verify.getByLabel('Website URL', { exact: true })).toHaveValue(site + '/login');
      await expect(verify.getByLabel('Folder', { exact: true })).toHaveValue('Synthetic folder');
      await expect(verify.getByLabel('Notes', { exact: true })).toHaveValue(
        'Synthetic note to preserve',
      );
      await expect(verify.getByRole('button', { name: 'Toggle favorite' })).toHaveText('★');
      await verify.getByRole('button', { name: /Generated fixture login/ }).click();
      assert.ok(
        (await verify.getByLabel('Password', { exact: true }).inputValue()) === generated,
        'The web vault must decrypt the generated login',
      );
      restartCredential = await denialChecks({
        context,
        worker,
        target,
        web: verify,
        checkFlag,
        toggle,
        inline,
        save,
      });
      assert.equal(
        loggedPlaintext,
        false,
        'Browser logs must not contain synthetic credential markers',
      );
      const cdp = await context.newCDPSession(target);
      const { product } = await cdp.send('Browser.getVersion');
      await cdp.detach();
      console.log(
        `${product}: exact-origin fill, independent site consent, explicit form import, and encrypted create/update verified from the web vault.`,
      );
    } finally {
      await context.close();
    }
    const restarted = await launch(display);
    restarted.setDefaultTimeout(7000);
    try {
      await restarted.addCookies([
        { name: 'fixture-user', value: 'extension-browser-test', url: vault },
      ]);
      const worker =
        restarted.serviceWorkers()[0] ?? (await restarted.waitForEvent('serviceworker'));
      const target = restarted.pages()[0];
      await target.goto(site);
      let popup = await actionPopup(restarted, worker, target);
      await popup.wait('Unlock Vaultflare');
      await popup.close();
      await target.getByLabel('Username', { exact: true }).click();
      await expect(target.locator('iframe')).toHaveCount(0);
      popup = await actionPopup(restarted, worker, target);
      await unlockPopup(popup, restartCredential);
      await popup.close();
      await target.getByLabel('Password', { exact: true }).click();
      await expect(
        target
          .frameLocator('iframe[title="Vaultflare suggestions"]')
          .getByRole('button', { name: /Alice on first site/ }),
      ).toBeVisible();
      const revoked = await worker.evaluate(() =>
        chrome.permissions.remove({ origins: ['https://127.0.0.1/*'] }),
      );
      assert.equal(revoked, true);
      await expect(target.locator('iframe')).toHaveCount(0);
      assert.ok((await target.getByLabel('Password', { exact: true }).inputValue()) === '');
      popup = await actionPopup(restarted, worker, target);
      await popup.wait(unconfigured);
      assert.doesNotMatch(await popup.text(), /Unlock Vaultflare/);
      await popup.close();
      const settings = await restarted.newPage();
      await settings.goto(new URL('/settings.html', worker.url()).href);
      await expect(settings.getByLabel('Vault HTTPS origin')).toHaveValue(vault);
      await expect(settings.getByRole('button', { name: 'Sign in to Vaultflare' })).toBeDisabled();
      console.log(
        'Browser restart stayed locked; revocation dismissed the visible inline menu without filling.',
      );
    } finally {
      await restarted.close();
    }
  }),
);
