import { expect, test } from './fixture';

const fixtureOrigin = 'http://127.0.0.1:4173';

test('keeps an initially empty status region mounted as notices change', async ({ page }) => {
  await page
    .context()
    .addCookies([{ name: 'fixture-user', value: crypto.randomUUID(), url: fixtureOrigin }]);
  let releaseSession!: () => void;
  let sessionRequested!: () => void;
  const heldSession = new Promise<void>((resolve) => {
    releaseSession = resolve;
  });
  const requestSeen = new Promise<void>((resolve) => {
    sessionRequested = resolve;
  });
  await page.route('**/api/session', async (route) => {
    sessionRequested();
    await heldSession;
    await route.continue();
  });

  const status = page.getByRole('status');
  const original = await (async () => {
    try {
      await page.goto('/');
      await requestSeen;
      await expect(page.getByText('Checking your authenticated session.')).toBeVisible();
      await expect(status).toHaveCount(1);
      await expect(status).toHaveText('');
      await expect(status).toHaveAttribute('aria-live', 'polite');
      await expect(status).toHaveAttribute('aria-atomic', 'true');
      await expect(status).not.toHaveClass(/notice/);
      const node = await status.elementHandle();
      if (!node) throw new Error('The status region was not mounted');
      return node;
    } finally {
      releaseSession();
    }
  })();
  await expect(page.getByRole('heading', { name: 'Make yourself at home' })).toBeVisible();
  expect(await status.evaluate((node, initial) => node === initial, original)).toBe(true);

  await page.getByLabel('Master password', { exact: true }).fill('first passphrase long enough');
  await page.getByLabel('Confirm master password').fill('different passphrase long enough');
  await page.getByRole('button', { name: 'Set up your vault' }).click();
  await expect(status).toContainText('Master passwords do not match.');
  await expect(status).toHaveClass(/notice/);
  expect(await status.evaluate((node, initial) => node === initial, original)).toBe(true);

  await page.getByRole('button', { name: 'Dismiss message' }).click();
  await expect(status).toHaveText('');
  await expect(status).not.toHaveClass(/notice/);
  expect(await status.evaluate((node, initial) => node === initial, original)).toBe(true);

  await page.getByRole('button', { name: 'Set up your vault' }).click();
  await expect(status).toContainText('Master passwords do not match.');
  expect(await status.evaluate((node, initial) => node === initial, original)).toBe(true);
});
