/* global chrome, document */
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { actionPopup } from './extension-popup.mjs';
import { other, password, site, vault } from './extension-harness.mjs';

export async function unlockPopup(popup, credential = password) {
  await popup.input('input[type=password]', credential);
  await popup.click('Unlock Vaultflare');
  await popup.wait('Logins for this site');
}

export async function checkUnsupportedOrigins(context, worker) {
  const page = await context.newPage();
  try {
    for (const url of ['http://127.0.0.1:4193/', 'chrome://version/']) {
      await page.goto(url);
      await expect(page).toHaveURL(url);
      if (url.startsWith('http:'))
        await expect(page.getByRole('heading', { name: 'Synthetic sign-in' })).toBeVisible();
      const popup = await actionPopup(context, worker, page);
      await popup.wait('No HTTPS login site');
      await popup.input('input:not([type])', 'Alice');
      await popup.wait('Search results');
      await popup.wait('Alice on first site');
      assert.equal(
        await popup.evaluate(
          () =>
            Array.from(document.querySelectorAll('button')).find(
              (button) => button.textContent === 'Fill',
            ).disabled,
        ),
        true,
      );
      await popup.close();
    }
  } finally {
    await page.close();
  }
}

export async function denialChecks({
  context,
  worker,
  target,
  web,
  checkFlag,
  toggle,
  inline,
  save,
}) {
  const user = target.getByLabel('Username', { exact: true });
  const passwordField = target.locator('input[type=password]');
  const menu = target.frameLocator('iframe[title="Vaultflare suggestions"]');
  const offer = target.frameLocator('iframe[title="Vaultflare save review"]');
  const alice = menu.getByRole('button', { name: /Alice on first site/ });
  const open = () => actionPopup(context, worker, target);
  const menuUrl = new URL('/menu.html', worker.url()).href;
  const empty = async () =>
    assert.ok(
      (await passwordField.inputValue()) === '',
      'A denied operation must not place a password',
    );
  const cookie = (name, value) => context.addCookies([{ name, value, url: vault }]);
  const mode = (value) => cookie('fixture-mode', value);

  for (const path of ['/hidden', '/foreign-action', '/frame', '/signup']) {
    await target.goto(site + path);
    const popup = await open();
    await popup.click('Fill');
    await popup.wait('No safe sign-in fields');
    if (path === '/frame')
      await expect(target.frameLocator('iframe').locator('input[type=password]')).toHaveValue('');
    else await empty();
    await popup.close();
  }
  await target.goto(site + '/username');
  let popup = await open();
  await popup.wait('Alice on first site');
  await popup.evaluate(() =>
    Array.from(document.querySelectorAll('li'))
      .find((row) => row.textContent.includes('Alice on first site'))
      .querySelector('button')
      .click(),
  );
  await popup.wait('Login filled.');
  await expect(user).toHaveValue('alice-reviewed');
  await expect(passwordField).toHaveCount(0);
  await popup.close();

  await target.goto(other);
  popup = await open();
  await popup.wait('Carol on second site');
  assert.doesNotMatch(await popup.text(), /Alice on first site/);
  await popup.close();

  await target.goto(site);
  popup = await open();
  await toggle(popup, inline);
  await checkFlag(popup, inline, true);
  await checkFlag(popup, save, true);
  await popup.close();
  await target.evaluate((url) => {
    const frame = document.createElement('iframe');
    frame.title = 'Uninvited menu';
    frame.src = url;
    frame.onload = () =>
      frame.contentWindow.postMessage(
        { type: 'vaultflare-invite', challenge: 'uninvited' },
        url.slice(0, -10),
      );
    document.body.appendChild(frame);
  }, menuUrl);
  const uninvited = target.frameLocator('iframe[title="Uninvited menu"]');
  await expect(uninvited.getByRole('status')).toHaveText('No active Vaultflare request.');
  await expect(uninvited.getByRole('button')).toHaveCount(0);
  assert.ok(
    !(await target.locator('body').innerHTML()).includes('synthetic-extension-entry-marker'),
  );

  async function choose() {
    await target.goto(site);
    await target.bringToFront();
    await user.click();
    const waiting = context.waitForEvent('page');
    await alice.click();
    const review = await waiting;
    await expect(review.getByRole('button', { name: 'Fill', exact: true })).toBeEnabled();
    return review;
  }
  for (const changed of ['form', 'port', 'tab', 'lock']) {
    const review = await choose();
    if (changed === 'form')
      await target.evaluate(() => document.forms[0].replaceWith(document.forms[0].cloneNode(true)));
    if (changed === 'port') await target.goto(other);
    if (changed === 'tab') await web.bringToFront();
    if (changed === 'lock') {
      popup = await open();
      await popup.click('Lock');
      await popup.wait('Vault locked.');
      await popup.close();
      await expect(review.getByRole('status')).toHaveText('Vault locked.');
    } else {
      await review.bringToFront();
      await review.getByRole('button', { name: 'Fill', exact: true }).click();
      await expect(review.getByRole('status')).toContainText(/changed|no longer active/);
    }
    await empty();
    await review.close();
  }
  await target.goto(site + '/blocked');
  popup = await open();
  await unlockPopup(popup);
  await popup.close();
  await user.click();
  // Wait for the fixture to remove the frame, rather than racing its insertion.
  await expect(target.locator('html')).toHaveAttribute('data-frame-blocked', 'true');
  await expect(target.locator('iframe')).toHaveCount(0);
  popup = await open();
  await popup.click('Fill');
  await popup.wait('Login filled.');
  assert.ok(
    (await passwordField.inputValue()).length > 0,
    'Toolbar fill must work without the iframe',
  );
  await popup.close();

  // Dismissal and navigation never import the draft or send an item write.
  await target.goto(site);
  let count = 0;
  const countWrites = (request) => {
    if (request.method() === 'PUT' && request.url().startsWith(`${vault}/api/vault/items/`))
      count++;
  };
  context.on('request', countWrites);
  await user.fill('unused-draft');
  await passwordField.fill('synthetic-do-not-capture');
  await offer.getByRole('button', { name: 'Dismiss' }).click();
  await expect(target.locator('iframe[title="Vaultflare save review"]')).toHaveCount(0);
  await passwordField.fill('synthetic-navigation-draft');
  const next = context.waitForEvent('page');
  await offer.getByRole('button', { name: 'Review sign-in with Vaultflare' }).click();
  const abandoned = await next;
  await expect(abandoned.getByRole('button', { name: 'Use this form' })).toBeVisible();
  await target.goto(other);
  await abandoned.bringToFront();
  await abandoned.getByRole('button', { name: 'Use this form' }).click();
  await expect(abandoned.getByRole('status')).toContainText('manually');
  await expect(abandoned.locator('input[type=password]')).toHaveCount(0);
  await abandoned.close();
  context.off('request', countWrites);
  assert.equal(count, 0);

  // A different writer advances the selected item after this toolbar indexed it.
  await web.bringToFront();
  await web.getByRole('button', { name: /Alice on first site/ }).click();
  await web.getByLabel('Username', { exact: true }).fill('web-won-the-conflict');
  await web.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(web.getByRole('status')).toContainText('Entry saved.');
  await target.goto(site);
  popup = await open();
  await popup.wait('Alice on first site');
  await popup.evaluate(() =>
    Array.from(document.querySelectorAll('li'))
      .find((row) => row.textContent.includes('Alice on first site'))
      .querySelectorAll('button')[1]
      .click(),
  );
  await popup.input('input[type=password]', 'synthetic-stale-password');
  await popup.click('Save update');
  await popup.wait('Review the latest login');
  await popup.close();
  await web.bringToFront();
  await expect(web.getByLabel('Username', { exact: true })).toHaveValue('web-won-the-conflict');
  await web.close();

  const writes = [];
  const observe = (request) => {
    if (request.method() === 'PUT' && request.url().startsWith(`${vault}/api/vault/items/`))
      writes.push({ url: request.url(), ciphertext: request.postData() });
  };
  context.on('request', observe);
  for (const state of ['drop-after', 'drop-before']) {
    await mode(state);
    popup = await open();
    await popup.click('New login');
    await popup.input('input[required][maxlength="200"]', `Synthetic ${state}`);
    await popup.input('input[type=password]', 'synthetic-ambiguous-password');
    await popup.click('Save new login');
    if (state === 'drop-before') {
      await popup.wait('retry the exact same encrypted write');
      await popup.click('Retry exact encrypted write');
    }
    await popup.wait('The stored encrypted record was verified.');
    await popup.close();
  }
  context.off('request', observe);
  assert.equal(writes.length, 3);
  assert.ok(
    writes[1].url === writes[2].url && writes[1].ciphertext === writes[2].ciphertext,
    'A retry must use the original UUID and identical encrypted request',
  );
  assert.ok(
    writes.every((record) => !record.ciphertext.includes('synthetic-ambiguous-password')),
    'Mutation payloads must not contain plaintext',
  );
  await mode('normal');
  const storage = JSON.stringify(await worker.evaluate(() => chrome.storage.local.get(null)));
  assert.ok(
    !storage.includes('synthetic-') &&
      !storage.includes('alice-reviewed') &&
      !storage.includes('web-won-the-conflict'),
    'Durable extension storage must not contain entries or credentials',
  );

  // A lost port cannot release a previously indexed password.
  await target.goto(site);
  const pagination = `${vault}/api/vault/items?*`;
  let disconnected = false;
  await context.route(pagination, async (route) => {
    if (!disconnected) {
      disconnected = true;
      await route.request().frame().page().close();
    } else await route.continue();
  });
  popup = await open();
  await popup.click('Fill');
  await popup.wait('transport');
  await empty();
  await popup.close();
  await context.unroute(pagination);

  await mode('expired');
  popup = await open();
  await popup.click('Fill');
  await popup.wait('Sign in to Vaultflare.');
  await empty();
  await popup.close();
  await mode('normal');
  popup = await open();
  await unlockPopup(popup);
  await popup.close();
  // Confirm the newly unlocked vault has attached to the sign-in document.
  await target.reload();
  await user.click();
  await expect(alice).toBeVisible();
  popup = await open();
  await cookie('fixture-user', 'different-fixture-principal');
  await popup.click('Fill');
  await popup.wait('Your authenticated vault or credentials changed.', 20_000);
  await empty();
  await popup.close();
  await cookie('fixture-user', 'extension-browser-test');

  popup = await open();
  await unlockPopup(popup);
  await worker.evaluate(() => {
    const original = Date.now;
    Date.now = () => original() + 300_100;
    setTimeout(() => {
      Date.now = original;
    }, 2500);
  });
  await popup.click('Fill');
  await popup.wait('Locked after five minutes of inactivity.');
  await empty();
  await popup.close();
  popup = await open();
  await unlockPopup(popup);
  await worker.evaluate(() => chrome.offscreen.closeDocument());
  await popup.wait('Lost the cryptographic host.');
  await empty();
  await popup.close();

  popup = await open();
  await unlockPopup(popup);
  await popup.close();
  const rotating = await context.newPage();
  await rotating.goto(vault);
  await rotating.getByLabel('Master password or recovery key', { exact: true }).fill(password);
  await rotating.getByRole('button', { name: /^Unlock vault/ }).click();
  await rotating.getByRole('button', { name: 'Vault settings' }).click();
  const replacement = 'synthetic rotated master passphrase';
  await rotating
    .getByLabel('Current master password or recovery key', { exact: true })
    .first()
    .fill(password);
  await rotating.getByLabel('New master password', { exact: true }).fill(replacement);
  await rotating.getByLabel('Confirm new master password', { exact: true }).fill(replacement);
  await rotating.getByRole('button', { name: 'Change master password', exact: true }).click();
  await expect(rotating.getByRole('status')).toContainText(/master password (?:was )?changed/i);
  await rotating.close();
  popup = await open();
  await popup.click('Fill');
  await popup.wait('Your authenticated vault or credentials changed.');
  await empty();
  await unlockPopup(popup, replacement);
  await popup.close();

  console.log(
    'Denied unsafe targets, stale document, failed auth, changed principal/wrapper, inactivity, and lost host. Verified CAS conflict and exact ambiguous retry.',
  );
  return replacement;
}
