import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '../browser/fixture';
import {
  SESSION_HEADER,
  initializeSchema,
  metadataSchema,
  mutateSchema,
  pageSchema,
  sessionSchema,
} from '../../shared/protocol';
import { decryptEntry, unlock } from '../../src/crypto';

const fixtureOrigin = 'http://127.0.0.1:4173';
const networkTimeout = process.env.CI ? 45_000 : 15_000;
const cryptoTimeout = 120_000;

async function expectNoStoredSecrets(page: Page, markers: string[]) {
  const storage = await page.evaluate(async () => ({
    local: { ...localStorage },
    session: { ...sessionStorage },
    caches: typeof caches === 'undefined' ? null : await caches.keys(),
    databases: await indexedDB.databases(),
  }));
  // When present, empty Cache Storage covers its contents, not only cache names.
  if (storage.caches === null) {
    if (
      !test.info().annotations.some((annotation) => annotation.type === 'cache-storage-unavailable')
    ) {
      test.info().annotations.push({
        type: 'cache-storage-unavailable',
        description: 'Cache Storage API is absent',
      });
    }
  } else {
    expect(storage.caches).toEqual([]);
  }
  expect(storage.databases).toEqual([]);
  const serialized = JSON.stringify({
    ...storage,
    cookies: await page.context().cookies(fixtureOrigin),
  });
  for (const marker of markers) expect(serialized).not.toContain(marker);
}

test('real worker encrypts, searches, locks, and unlocks a persisted vault', async ({ page }) => {
  const masterPassword = 'fast-smoke-master-passphrase-marker';
  const entryName = 'fast-smoke-private-account-marker';
  const username = 'fast-smoke-private-username-marker';
  const entryPassword = 'fast-smoke-entry-password-marker';
  const notes = 'fast-smoke-private-notes-marker';
  // Observe the app's real fetch arguments without changing requests or responses.
  await page.addInitScript((sessionHeader) => {
    const observed = window as typeof window & {
      __vaultWrites: {
        method: string;
        path: string;
        body: string | null;
        session: string | null;
      }[];
    };
    observed.__vaultWrites = [];
    const fetch = window.fetch;
    window.fetch = (input, init) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        location.href,
      );
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      if (
        url.origin === location.origin &&
        url.pathname.startsWith('/api/') &&
        ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
      ) {
        observed.__vaultWrites.push({
          method,
          path: url.pathname,
          body: typeof init?.body === 'string' ? init.body : null,
          session: new Headers(
            init?.headers ?? (input instanceof Request ? input.headers : undefined),
          ).get(sessionHeader),
        });
      }
      return fetch.call(window, input, init);
    };
  }, SESSION_HEADER);
  await page
    .context()
    .addCookies([{ name: 'fixture-user', value: randomUUID(), url: fixtureOrigin }]);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Make yourself at home' })).toBeVisible();
  await page.getByLabel('Master password', { exact: true }).fill(masterPassword);
  await page.getByLabel('Confirm master password', { exact: true }).fill(masterPassword);
  await page.getByRole('button', { name: 'Set up your vault' }).click();

  // This key is produced by the app's real module worker, after Argon2/Web Crypto initialization.
  const recovery = page.locator('.recovery-secret');
  await expect(recovery).toBeVisible({ timeout: cryptoTimeout });
  const recoverySecret = (await recovery.textContent())?.trim() ?? '';
  expect(recoverySecret).toBeTruthy();
  const markers = [masterPassword, entryName, username, entryPassword, notes, recoverySecret];
  await page.getByLabel('I saved my recovery key securely.').check();
  await page.getByRole('button', { name: 'Create my vault' }).click();
  await expect(page.getByRole('heading', { name: 'Your vault', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill(entryName);
  await page.getByLabel('Username', { exact: true }).fill(username);
  await page.getByLabel('Password', { exact: true }).fill(entryPassword);
  await page.getByLabel('Notes', { exact: true }).pressSequentially(notes);
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue(notes);
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Entry saved.');

  const rows = page.locator('.entry-row');
  const search = page.getByLabel('Search vault');
  await search.fill('not-a-matching-account');
  await expect(rows).toHaveCount(0);
  await search.fill(username);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(entryName);
  await expect(rows.first()).toContainText(username);
  await rows.first().click();
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue(entryPassword);
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue(notes);

  // APIRequestContext shares the fixture cookie and reads committed server state.
  const sessionResponse = await page.request.get('/api/session', { timeout: networkTimeout });
  expect(sessionResponse.status()).toBe(200);
  const { identity } = sessionSchema.parse(await sessionResponse.json());
  const headers = { [SESSION_HEADER]: identity };
  const metadataResponse = await page.request.get('/api/vault', {
    headers,
    timeout: networkTimeout,
  });
  expect(metadataResponse.status()).toBe(200);
  const metadata = metadataSchema.parse(await metadataResponse.json());
  const query = new URLSearchParams({
    vaultId: metadata.id,
    revision: String(metadata.revision),
    after: '',
  });
  const itemsResponse = await page.request.get(`/api/vault/items?${query}`, {
    headers,
    timeout: networkTimeout,
  });
  expect(itemsResponse.status()).toBe(200);
  const itemPage = pageSchema.parse(await itemsResponse.json());
  expect(itemPage.revision).toBe(metadata.revision);
  expect(itemPage.items).toHaveLength(1);
  const item = itemPage.items[0];
  expect(item.version).toBe(1);
  expect(item.data).toMatchObject({ algorithm: 'AES-256-GCM' });
  if (!item.data) throw new Error('The committed entry has no ciphertext');
  const verificationKey = await unlock(metadata.bundle, metadata.id, masterPassword);
  const verifiedEntry = await decryptEntry(
    verificationKey,
    metadata.id,
    item.id,
    item.version,
    item.data,
  );
  expect(verifiedEntry).toMatchObject({
    name: entryName,
    username,
    password: entryPassword,
    notes,
  });
  console.log('Cross-runtime encrypted entry integrity verified.');

  const writes = await page.evaluate(
    () =>
      (
        window as typeof window & {
          __vaultWrites: {
            method: string;
            path: string;
            body: string | null;
            session: string | null;
          }[];
        }
      ).__vaultWrites,
  );
  const setupWrite = writes.find((write) => write.method === 'POST' && write.path === '/api/vault');
  const itemWrite = writes.find(
    (write) => write.method === 'PUT' && write.path === `/api/vault/items/${item.id}`,
  );
  if (!setupWrite?.body || !itemWrite?.body) throw new Error('Expected vault and item API writes');
  const initialization = initializeSchema.parse(JSON.parse(setupWrite.body));
  const mutation = mutateSchema.parse(JSON.parse(itemWrite.body));
  expect(initialization).toEqual({ id: metadata.id, bundle: metadata.bundle });
  expect(mutation).toEqual({
    vaultId: metadata.id,
    expectedVersion: 0,
    expectedWrappingVersion: metadata.wrappingVersion,
    data: item.data,
  });
  const persisted = JSON.stringify({ metadata, items: itemPage.items });
  for (const marker of markers) expect(persisted).not.toContain(marker);
  await expectNoStoredSecrets(page, markers);

  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await expect(page.getByLabel('Master password or recovery key', { exact: true })).toBeVisible();
  await expect(rows).toHaveCount(0);
  for (const label of ['Entry name', 'Username', 'Password', 'Notes']) {
    await expect(page.getByLabel(label, { exact: true })).toHaveCount(0);
  }
  for (const marker of [entryName, username, entryPassword, notes, recoverySecret]) {
    await expect(page.locator('body')).not.toContainText(marker);
  }

  writes.splice(
    0,
    writes.length,
    ...(await page.evaluate(
      () =>
        (
          window as typeof window & {
            __vaultWrites: {
              method: string;
              path: string;
              body: string | null;
              session: string | null;
            }[];
          }
        ).__vaultWrites,
    )),
  );
  // Reload removes the previous UI state; unlocking must fetch and decrypt the committed entry.
  await page.reload();
  await page.getByLabel('Master password or recovery key', { exact: true }).fill(masterPassword);
  await page.getByRole('button', { name: 'Unlock vault' }).click();
  await expect(page.getByRole('heading', { name: 'Your vault', exact: true })).toBeVisible({
    timeout: cryptoTimeout,
  });
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(entryName);
  await rows.first().click();
  await expect(page.getByLabel('Username', { exact: true })).toHaveValue(username);
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue(entryPassword);
  // Verify the hydrated note data/default here; live textarea-value rendering
  // remains covered by the required full Chromium suite.
  await expect(page.getByLabel('Notes', { exact: true })).toHaveJSProperty('defaultValue', notes);
  writes.push(
    ...(await page.evaluate(
      () =>
        (
          window as typeof window & {
            __vaultWrites: {
              method: string;
              path: string;
              body: string | null;
              session: string | null;
            }[];
          }
        ).__vaultWrites,
    )),
  );
  await expectNoStoredSecrets(page, markers);
  // Check all observed writes, including any made during lock/reload/unlock.
  for (const write of writes) {
    expect(write.session).toBe(identity);
    expect(write.body).not.toBeNull();
  }
  const apiWrites = writes.map((write) => write.body ?? '').join('\n');
  for (const marker of markers) expect(apiWrites).not.toContain(marker);
});
