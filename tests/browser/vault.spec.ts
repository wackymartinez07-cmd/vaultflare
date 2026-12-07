import { expect, test, type Page } from './fixture';
import { readFile } from 'node:fs/promises';
import { bundleSchema, MAX_ITEMS, PAGE_SIZE, SESSION_HEADER } from '../../shared/protocol';
import { initialize } from '../../src/crypto';

const password = 'browser test master passphrase';
const fixtureOrigin = 'http://127.0.0.1:4173';
const networkTimeout = process.env.CI ? 45_000 : 15_000;

async function setFixtureUser(page: Page, user: string) {
  await page.context().addCookies([{ name: 'fixture-user', value: user, url: fixtureOrigin }]);
}

async function setup(page: Page, user = crypto.randomUUID()) {
  await setFixtureUser(page, user);
  await page.goto('/');
  await page.getByLabel('Master password', { exact: true }).fill(password);
  await page.getByLabel('Confirm master password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Set up your vault' }).click();
  const secret = await page.locator('.recovery-secret').textContent();
  await page.getByLabel('I saved my recovery key securely.').check();
  await page.getByRole('button', { name: 'Create my vault' }).click();
  await expect(page.getByRole('heading', { name: 'Your vault', exact: true })).toBeVisible();
  return secret!;
}
async function unlock(page: Page, credential = password, recovery = false) {
  await page.getByLabel('Master password or recovery key', { exact: true }).fill(credential);
  if (recovery) await page.getByLabel('Use recovery key', { exact: true }).check();
  await page.getByRole('button', { name: 'Unlock vault' }).click();
  await expect(page.getByRole('heading', { name: 'Your vault', exact: true })).toBeVisible();
}
async function add(page: Page) {
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill('Example account');
  await page.getByLabel('Username', { exact: true }).fill('private-browser-user');
  await page.getByLabel('Password', { exact: true }).fill('test-entry-secret-marker');
  await page.getByLabel('Website URL', { exact: true }).fill('https://example.test');
  await page.getByLabel('Folder', { exact: true }).fill('Personal');
  await page.getByLabel('Notes', { exact: true }).fill('<img src=x onerror=alert(1)>');
  await page.getByRole('button', { name: 'Toggle favorite' }).click();
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Entry saved.');
}

type FixtureVault = {
  metadata: { id: string; revision: number; wrappingVersion: number; bundle: unknown };
  items: { id: string; version: number; data: unknown }[];
};

// APIRequestContext shares the fixture cookie but bypasses page routes, so these
// reads verify what was actually committed rather than an intercepted response.
async function storedVault(page: Page): Promise<FixtureVault> {
  const sessionResponse = await page.request.get('/api/session', { timeout: networkTimeout });
  expect(sessionResponse.status()).toBe(200);
  const session = (await sessionResponse.json()) as { identity: string };
  const headers = { [SESSION_HEADER]: session.identity };
  const metadataResponse = await page.request.get('/api/vault', {
    headers,
    timeout: networkTimeout,
  });
  expect(metadataResponse.status()).toBe(200);
  const metadata = (await metadataResponse.json()) as FixtureVault['metadata'];
  expect(metadata).not.toBeNull();
  const itemsResponse = await page.request.get(
    `/api/vault/items?vaultId=${encodeURIComponent(metadata.id)}&revision=${metadata.revision}&after=`,
    { headers, timeout: networkTimeout },
  );
  expect(itemsResponse.status()).toBe(200);
  const result = (await itemsResponse.json()) as {
    revision: number;
    items: FixtureVault['items'];
  };
  expect(result.revision).toBe(metadata.revision);
  return { metadata, items: result.items };
}

async function addNamedEntry(page: Page, name: string, notes: string) {
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill(name);
  await page.getByLabel('Notes', { exact: true }).fill(notes);
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Entry saved.');
}

async function provisionOtherAccount(page: Page, state: 'empty' | 'tombstone' | 'populated') {
  const user = crypto.randomUUID();
  const other = await page.context().newPage();
  await other.bringToFront();
  try {
    await setup(other, user);
    if (state !== 'empty') {
      await addNamedEntry(other, 'Other account entry', 'Other account secret');
      if (state === 'tombstone') {
        other.once('dialog', (dialog) => dialog.accept());
        await other.getByRole('button', { name: 'Delete', exact: true }).click();
        await expect(other.getByRole('status')).toContainText('Entry deleted.');
      }
    }
    // Empty and tombstone-only pages are valid when the vault binding matches.
    await other.getByRole('button', { name: 'Sync', exact: false }).click();
    await expect(other.getByRole('status')).toContainText('Vault synchronized.');
    await expect(other.getByRole('heading', { name: 'Your vault', exact: true })).toBeVisible();
    const vault = await storedVault(other);
    if (state === 'empty') expect(vault.items).toHaveLength(0);
    if (state === 'populated') expect(vault.items).toHaveLength(1);
    if (state === 'tombstone') {
      expect(vault.items).toEqual([expect.objectContaining({ version: 2, data: null })]);
    }
    return { user, vault };
  } finally {
    await other.close();
    await page.bringToFront();
  }
}

// A gate uses real Node time, not the page's mocked clock. Always release it in
// a finally block; the deadline also prevents a failed test from hanging a route.
function requestGate() {
  let arrived = false;
  let released = false;
  return {
    async hold() {
      arrived = true;
      await expect.poll(() => released, { timeout: process.env.CI ? 90_000 : 30_000 }).toBe(true);
    },
    async waitForRequest() {
      await expect.poll(() => arrived, { timeout: networkTimeout }).toBe(true);
    },
    release() {
      released = true;
    },
  };
}

const metadataUrl = (url: URL) => url.pathname === '/api/vault';
const itemPageUrl = (url: URL) => url.pathname === '/api/vault/items';
const itemWriteUrl = (url: URL) => /^\/api\/vault\/items\/[^/]+$/.test(url.pathname);
const wrappingUrl = (url: URL) => url.pathname === '/api/vault/wrappings';

// Fail before forwarding so the fixture has definitely not committed. Record the
// exact bytes and URL of every retry; a newly encrypted replacement is unsafe.
async function loseFirstWrite(page: Page, matches: (url: URL) => boolean, method = 'PUT') {
  const attempts: { path: string; body: string | null }[] = [];
  await page.route(matches, async (route) => {
    const request = route.request();
    if (request.method() !== method) return route.continue();
    attempts.push({ path: new URL(request.url()).pathname, body: request.postData() });
    if (attempts.length === 1) return route.abort('failed');
    await route.continue();
  });
  return attempts;
}

async function proofPrepareImport(page: Page) {
  await page.getByRole('button', { name: 'Vault settings' }).click();
  const download = page.waitForEvent('download', { timeout: networkTimeout });
  await page.getByRole('button', { name: 'Download encrypted backup' }).click();
  const backup = await (await download).path();
  expect(backup).toBeTruthy();
  await page.getByLabel('Encrypted backup file').setInputFiles(backup!);
  await page.getByLabel('Backup master password or recovery key').fill(password);
}

async function proofSessionHeaders(page: Page) {
  const response = await page.request.get('/api/session', { timeout: networkTimeout });
  expect(response.status()).toBe(200);
  const session = (await response.json()) as { identity: string };
  return { [SESSION_HEADER]: session.identity, origin: fixtureOrigin };
}

test('vault lifecycle, encrypted backup/restore, credential rotation and storage policy', async ({
  page,
}) => {
  const plaintextRequests: string[] = [];
  const unexpectedNetwork: string[] = [];
  const consoleErrors: string[] = [];
  page.on('request', (request) => {
    if (!request.url().startsWith('http://127.0.0.1:4173')) unexpectedNetwork.push(request.url());
    if (request.url().includes('/api/') && request.postData())
      plaintextRequests.push(request.postData()!);
  });
  page.on('pageerror', (error) => consoleErrors.push(error.message));
  const recovery = await setup(page);
  await add(page);
  await expect(page.locator('.entry-row')).toHaveCount(1);
  await page.getByLabel('Search vault').fill('missing');
  await expect(page.locator('.entry-row')).toHaveCount(0);
  await page.getByLabel('Search vault').fill('private-browser-user');
  await expect(page.locator('.entry-row')).toHaveCount(1);
  await page.getByLabel('Search vault').clear();
  await page.getByRole('button', { name: 'Vault settings' }).click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download encrypted backup' }).click();
  const download = await downloadPromise;
  const path = await download.path();
  const text = await readFile(path!, 'utf8');
  expect(text).not.toContain('test-entry-secret-marker');
  expect(text).not.toContain('private-browser-user');
  await page
    .getByLabel('Current master password or recovery key', { exact: true })
    .first()
    .fill(password);
  await page
    .getByLabel('New master password', { exact: true })
    .fill('replacement browser master password');
  await page
    .getByLabel('Confirm new master password', { exact: true })
    .fill('replacement browser master password');
  await page.getByRole('button', { name: 'Change master password', exact: true }).click();
  await expect(page.getByRole('status')).toContainText(/master password (?:was )?changed/i);
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Unlock vault' }).click();
  await expect(page.getByRole('status')).toContainText('Cryptographic operation failed');
  await unlock(page, 'replacement browser master password');
  await page.locator('.entry-row').first().click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Entry deleted.');
  await expect(page.locator('.entry-row')).toHaveCount(0);
  await page.getByRole('button', { name: 'Vault settings' }).click();
  await page.getByLabel('Encrypted backup file').setInputFiles(path!);
  await page.getByLabel('Backup master password or recovery key').fill(password);
  await page.getByRole('button', { name: 'Validate and import' }).click();
  await expect(page.getByRole('status')).toContainText('Imported 1 entries.');
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await unlock(page, recovery, true);
  await expect(page.locator('.entry-row')).toHaveCount(1);
  expect(plaintextRequests.join('')).not.toMatch(
    /test-entry-secret-marker|private-browser-user|browser test master passphrase|replacement browser master password/,
  );
  const storage = await page.evaluate(async () => ({
    local: { ...localStorage },
    session: { ...sessionStorage },
    caches: await caches.keys(),
    databases: await indexedDB.databases(),
  }));
  expect(Object.keys(storage.local).filter((key) => key !== 'vaultflare-theme')).toEqual([]);
  expect(storage.session).toEqual({});
  expect(storage.caches).toEqual([]);
  expect(storage.databases).toEqual([]);
  expect(unexpectedNetwork).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('two tabs preserve a conflicting draft and allow an explicit separate copy', async ({
  page,
  context,
}) => {
  await setup(page);
  await add(page);
  const other = await context.newPage();
  await other.bringToFront();
  await other.goto('/');
  await unlock(other);
  await other.locator('.entry-row').first().click();
  await page.bringToFront();
  await page.getByLabel('Notes', { exact: true }).fill('First tab draft');
  await other.bringToFront();
  await other.getByLabel('Notes', { exact: true }).fill('Second tab accepted change');
  await other.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(other.getByRole('status')).toContainText('Entry saved.');
  await page.bringToFront();
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.locator('.conflict')).toBeVisible();
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue('First tab draft');
  await page.getByRole('button', { name: 'Save as new entry', exact: true }).click();
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Entry saved.');
  await expect(page.locator('.entry-row')).toHaveCount(2);
});

test('existing folder suggestions retain an accessible label when adding another entry', async ({
  page,
}) => {
  await setup(page);
  await add(page);
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill('Another login');
  await page.getByLabel('Folder', { exact: true }).fill('Personal');
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Entry saved.');
  await page.getByRole('button', { name: '▱ Personal', exact: true }).click();
  await expect(page.locator('.entry-row')).toHaveCount(2);
});

test('inactivity lock clears the UI and a late sync cannot unlock it', async ({ page }) => {
  await page.clock.install();
  await setup(page);
  await add(page);
  await page.clock.fastForward(301000);
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await expect(page.locator('textarea')).toHaveCount(0);
  await page.clock.resume();
  await unlock(page);
  const gate = requestGate();
  let delivered = false;
  await page.route(itemPageUrl, async (route) => {
    const response = await route.fetch({ timeout: networkTimeout });
    await gate.hold();
    await route.fulfill({ response }).catch(() => {});
    delivered = true;
  });
  try {
    await page.getByRole('button', { name: 'Sync', exact: false }).click();
    await gate.waitForRequest();
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  } finally {
    gate.release();
  }
  await expect.poll(() => delivered, { timeout: networkTimeout }).toBe(true);
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await expect(page.locator('.entry-row')).toHaveCount(0);
});

for (const unlockFirst of [false, true]) {
  test(`a late item save remains reconcilable across lock (${unlockFirst ? 'unlock first' : 'commit first'})`, async ({
    page,
  }) => {
    await setup(page);
    await page.getByRole('button', { name: 'New entry' }).click();
    await page.getByLabel('Entry name', { exact: true }).fill('Late entry');
    await page.getByLabel('Notes', { exact: true }).fill('Late private draft');
    const gate = requestGate();
    let id = '';
    await page.route(itemWriteUrl, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      id = new URL(route.request().url()).pathname.split('/').at(-1)!;
      await gate.hold();
      const response = await route.fetch({ timeout: networkTimeout });
      await route.fulfill({ response });
    });
    try {
      await page.getByRole('button', { name: 'Save entry', exact: true }).click();
      await gate.waitForRequest();
      await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
      await expect(page.locator('body')).not.toContainText('Late private draft');

      const response = page.waitForResponse(
        (result) => itemWriteUrl(new URL(result.url())) && result.request().method() === 'PUT',
        { timeout: networkTimeout },
      );
      if (!unlockFirst) {
        gate.release();
        expect((await response).status()).toBe(200);
      }
      await unlock(page);
      await expect(page.getByRole('alert')).toContainText(`Entry ID: ${id}`);
      if (unlockFirst) {
        await page.getByRole('button', { name: 'Check save status' }).click();
        await expect(page.getByRole('status')).toContainText('still in progress');
        await expect(page.getByRole('button', { name: 'Retry save' })).toHaveCount(0);
        gate.release();
        expect((await response).status()).toBe(200);
      }
      await expect(async () => {
        await page.getByRole('button', { name: 'Check save status' }).click();
        await expect(page.getByRole('status')).toContainText('Entry saved.', { timeout: 1000 });
      }).toPass({ timeout: networkTimeout });
      await expect(page.getByRole('button', { name: 'Check save status' })).toHaveCount(0);
      await page.locator('.entry-row').first().click();
      await expect(page.getByLabel('Notes', { exact: true })).toHaveValue('Late private draft');
    } finally {
      gate.release();
    }
  });
}

test('a late rejected item save preserves the competing version for review', async ({ page }) => {
  await setup(page);
  await addNamedEntry(page, 'Contended entry', 'Original note');
  await page.getByLabel('Notes', { exact: true }).fill('Losing edit');
  const gate = requestGate();
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    await gate.hold();
    const response = await route.fetch({ timeout: networkTimeout });
    await route.fulfill({ response });
  });
  let other: Page | undefined;
  try {
    await page.getByRole('button', { name: 'Save entry', exact: true }).click();
    await gate.waitForRequest();
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    other = await page.context().newPage();
    await other.goto('/');
    await unlock(other);
    await other.locator('.entry-row').first().click();
    await other.getByLabel('Notes', { exact: true }).fill('Winning edit');
    await other.getByRole('button', { name: 'Save entry', exact: true }).click();
    await expect(other.getByRole('status')).toContainText('Entry saved.');
    await other.close();
    other = undefined;
    await page.bringToFront();
    await unlock(page);
    await expect(page.getByRole('button', { name: 'Check save status' })).toBeVisible();
    const response = page.waitForResponse(
      (result) => itemWriteUrl(new URL(result.url())) && result.request().method() === 'PUT',
      { timeout: networkTimeout },
    );
    gate.release();
    expect((await response).status()).toBe(409);
    await expect(async () => {
      await page.getByRole('button', { name: 'Check save status' }).click();
      await expect(page.getByRole('status')).toContainText('not confirmed', { timeout: 1000 });
    }).toPass({ timeout: networkTimeout });
    await expect(page.getByRole('status')).toContainText('lock cleared the draft');
    await page.locator('.entry-row').first().click();
    await expect(page.getByLabel('Notes', { exact: true })).toHaveValue('Winning edit');
  } finally {
    gate.release();
    if (other) await other.close();
  }
});

test('locking during snapshot metadata prevents subsequent item page reads', async ({ page }) => {
  await setup(page);
  await addNamedEntry(page, 'Read boundary', 'Private note');
  const gate = requestGate();
  let itemReads = 0;
  let delivered = false;
  await page.route(itemPageUrl, async (route) => {
    itemReads++;
    await route.continue();
  });
  await page.route(metadataUrl, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch({ timeout: networkTimeout });
    await gate.hold();
    await route.fulfill({ response }).catch(() => {});
    delivered = true;
  });
  const aborted = page.waitForEvent('requestfailed', {
    predicate: (request) => metadataUrl(new URL(request.url())),
    timeout: networkTimeout,
  });
  try {
    await page.getByRole('button', { name: 'Sync', exact: false }).click();
    await gate.waitForRequest();
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  } finally {
    gate.release();
  }
  await aborted;
  await expect.poll(() => delivered, { timeout: networkTimeout }).toBe(true);
  await page.waitForTimeout(100);
  expect(itemReads).toBe(0);
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await expect(page.locator('.entry-row')).toHaveCount(0);
});

for (const operation of ['unlock', 'rotate'] as const) {
  test(`locking cancels held ${operation} metadata before credentials reach the worker`, async ({
    page,
  }) => {
    await setup(page);
    if (operation === 'unlock') {
      await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    } else {
      await page.getByRole('button', { name: 'Vault settings' }).click();
      await page
        .getByLabel('Current master password or recovery key', { exact: true })
        .first()
        .fill(password);
      await page.getByLabel('New master password', { exact: true }).fill('new rotation password');
      await page
        .getByLabel('Confirm new master password', { exact: true })
        .fill('new rotation password');
    }
    await page.evaluate(() => {
      const tracked = window as unknown as { cryptoOperations: string[] };
      tracked.cryptoOperations = [];
      const original = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (this: Worker, message: unknown, ...args: unknown[]) {
        if (message && typeof message === 'object' && 'request' in message) {
          const request = message.request;
          if (
            request &&
            typeof request === 'object' &&
            'op' in request &&
            typeof request.op === 'string'
          )
            tracked.cryptoOperations.push(request.op);
        }
        return Reflect.apply(original, this, [message, ...args]);
      } as typeof Worker.prototype.postMessage;
    });
    const gate = requestGate();
    await page.route(metadataUrl, async (route) => {
      const response = await route.fetch({ timeout: networkTimeout });
      await gate.hold();
      await route.fulfill({ response }).catch(() => {});
    });
    const aborted = page.waitForEvent('requestfailed', {
      predicate: (request) => metadataUrl(new URL(request.url())),
      timeout: networkTimeout,
    });
    try {
      if (operation === 'unlock') {
        await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
        await page.getByRole('button', { name: 'Unlock vault' }).click();
      } else {
        await page.getByRole('button', { name: 'Change master password', exact: true }).click();
      }
      await gate.waitForRequest();
      await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
      await aborted;
    } finally {
      gate.release();
    }
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    const operations = await page.evaluate(() => {
      const tracked = window as unknown as { cryptoOperations: string[] };
      return tracked.cryptoOperations;
    });
    expect(operations).not.toContain(operation);
  });
}

test('lock-cleared mutations release held plaintext', async () => {
  const source = await readFile(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  const save = source.slice(source.indexOf('function save('), source.indexOf('function remove('));
  const remove = source.slice(
    source.indexOf('function remove('),
    source.indexOf('const currentRow ='),
  );
  expect(save.slice(save.indexOf('void run('))).not.toMatch(/\bdraft\b/);
  expect(remove.slice(remove.indexOf('void run('))).not.toMatch(/\bdraft\b/);
  expect(save.indexOf('held.entry = undefined;')).toBeGreaterThan(-1);
  expect(save.indexOf('held.entry = undefined;')).toBeLessThan(save.indexOf('await encrypting;'));
  expect(source).toContain('value.credential = undefined');
  expect(source).toContain('value.password = undefined');
  expect(source).toContain('value.entries.length = 0');
  expect(source).toContain('clearSensitive();');
  expect(source).toContain('readAbort.current?.abort()');
});

test.describe('Retry-After guidance outside UTC', () => {
  test.use({ timezoneId: 'Asia/Manila' });

  for (const [header, guidance] of [
    ['170', 'Wait 170 seconds'],
    ['0', 'Wait 0 seconds'],
    ['000170', 'Wait 170 seconds'],
    ['Sun, 06 Nov 1994 08:49:37 GMT', 'Retry after Sun, 06 Nov 1994 08:49:37 GMT'],
    ['Sunday, 06-Nov-94 08:49:37 GMT', 'Retry after Sunday, 06-Nov-94 08:49:37 GMT'],
    ['Thursday, 01-Feb-74 08:49:37 GMT', 'Retry after Thursday, 01-Feb-74 08:49:37 GMT'],
    ['Sun Nov  6 08:49:37 1994', 'Retry after Sun Nov  6 08:49:37 1994'],
    ['Thu, 29 Feb 2024 08:49:37 GMT', 'Retry after Thu, 29 Feb 2024 08:49:37 GMT'],
    ['Fri, 29 Feb 2024 08:49:37 GMT', 'Wait before trying again'],
    ['Wed, 29 Feb 2023 08:49:37 GMT', 'Wait before trying again'],
    ['Sun, 06 Nov 1994 24:00:00 GMT', 'Wait before trying again'],
    ['not-a-date', 'Wait before trying again'],
  ] as const) {
    test(`rate-limit guidance handles Retry-After ${header}`, async ({ page }) => {
      await setup(page);
      await page.clock.setFixedTime(new Date('2026-11-18T03:00:00Z'));
      await page.route(metadataUrl, (route) =>
        route.fulfill({
          status: 429,
          headers: { 'Retry-After': header },
          json: { error: 'limited' },
        }),
      );
      await page.getByRole('button', { name: 'Sync', exact: false }).click();
      await expect(page.getByRole('status')).toContainText(guidance);
    });
  }
});

test('an uncertain post-lock save retries only the same encrypted operation', async ({ page }) => {
  await setup(page);
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill('Uncertain entry');
  await page.getByLabel('Notes', { exact: true }).fill('Uncertain private draft');
  const gate = requestGate();
  const attempts: { url: string; body: string | null }[] = [];
  let aborted = false;
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    attempts.push({ url: route.request().url(), body: route.request().postData() });
    if (attempts.length === 1) {
      await gate.hold();
      await route.abort('failed');
      aborted = true;
    } else {
      await route.continue();
    }
  });
  try {
    await page.getByRole('button', { name: 'Save entry', exact: true }).click();
    await gate.waitForRequest();
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await unlock(page);
    gate.release();
    await expect.poll(() => aborted, { timeout: networkTimeout }).toBe(true);
    await expect(async () => {
      await page.getByRole('button', { name: 'Check save status' }).click();
      await expect(page.getByRole('button', { name: 'Retry save' })).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: networkTimeout });
    await page.getByRole('button', { name: 'Retry save' }).click();
    await expect(page.getByRole('status')).toContainText('Entry saved.');
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(attempts[0].body).not.toContain('Uncertain private draft');
  } finally {
    gate.release();
  }
});

test('a locked item receipt is only shown to its original authenticated vault', async ({
  page,
}) => {
  const otherUser = crypto.randomUUID();
  const other = await page.context().newPage();
  await setup(other, otherUser);
  await other.close();
  const owner = crypto.randomUUID();
  await setup(page, owner);
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill('Account-scoped pending entry');
  const gate = requestGate();
  let id = '';
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    id = new URL(route.request().url()).pathname.split('/').at(-1)!;
    await gate.hold();
    await route.continue();
  });
  try {
    await page.getByRole('button', { name: 'Save entry', exact: true }).click();
    await gate.waitForRequest();
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await setFixtureUser(page, otherUser);
    await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Unlock vault' }).click();
    await expect(page.getByRole('status')).toContainText(/session or vault changed/i);
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await unlock(page);
    await expect(page.getByRole('button', { name: 'Check save status' })).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(id);

    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await setFixtureUser(page, owner);
    await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Unlock vault' }).click();
    await expect(page.getByRole('status')).toContainText(/session or vault changed/i);
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await unlock(page);
    await expect(page.getByRole('alert')).toContainText(`Entry ID: ${id}`);
  } finally {
    gate.release();
  }
});

for (const mode of ['concealed', 'silent'] as const) {
  test(`a held snapshot fails closed after a ${mode} principal switch`, async ({ page }) => {
    const other = await provisionOtherAccount(page, 'populated');
    await setup(page);
    await addNamedEntry(page, 'Original principal entry', 'Private original note');
    const gate = requestGate();
    let first = true;
    let itemReads = 0;
    await page.route(metadataUrl, async (route) => {
      if (!first || route.request().method() !== 'GET') return route.continue();
      first = false;
      const response = await route.fetch({ timeout: networkTimeout });
      await gate.hold();
      await route.fulfill({ response }).catch(() => {});
    });
    await page.route(itemPageUrl, async (route) => {
      itemReads++;
      await route.continue();
    });
    try {
      await page.getByRole('button', { name: 'Sync', exact: false }).click();
      await gate.waitForRequest();
      await setFixtureUser(page, other.user);
      if (mode === 'concealed') {
        const aborted = page.waitForEvent('requestfailed', {
          predicate: (request) => metadataUrl(new URL(request.url())),
          timeout: networkTimeout,
        });
        await page.evaluate(() => window.dispatchEvent(new Event('blur')));
        await aborted;
      } else {
        const denied = page.waitForResponse(
          (response) => itemPageUrl(new URL(response.url())) && response.status() === 403,
          { timeout: networkTimeout },
        );
        gate.release();
        await denied;
      }
      await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
      await expect(page.locator('.entry-row')).toHaveCount(0);
      if (mode === 'concealed') expect(itemReads).toBe(0);
      else expect(itemReads).toBe(1);
    } finally {
      gate.release();
    }
  });
}

test('a pending old item CAS resolves without retry after a concurrent wrapper change', async ({
  page,
}) => {
  const replacement = 'new wrapper for late item';
  await setup(page);
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill('Old wrapper entry');
  const gate = requestGate();
  let status = 0;
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    await gate.hold();
    const response = await route.fetch({ timeout: networkTimeout });
    status = response.status();
    await route.fulfill({ response });
  });
  let other: Page | undefined;
  try {
    await page.getByRole('button', { name: 'Save entry', exact: true }).click();
    await gate.waitForRequest();
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    other = await page.context().newPage();
    await other.goto('/');
    await unlock(other);
    await other.getByRole('button', { name: 'Vault settings' }).click();
    await other
      .getByLabel('Current master password or recovery key', { exact: true })
      .first()
      .fill(password);
    await other.getByLabel('New master password', { exact: true }).fill(replacement);
    await other.getByLabel('Confirm new master password', { exact: true }).fill(replacement);
    await other.getByRole('button', { name: 'Change master password', exact: true }).click();
    await expect(other.getByRole('status')).toContainText('master password was changed');
    await other.close();
    other = undefined;
    await page.bringToFront();
    await unlock(page, replacement);
    await page.getByRole('button', { name: 'Check save status' }).click();
    await expect(page.getByRole('status')).toContainText('not saved: vault credentials changed');
    await expect(page.getByRole('button', { name: 'Retry save' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Check save status' })).toHaveCount(0);
    gate.release();
    await expect.poll(() => status, { timeout: networkTimeout }).toBe(409);
    await page.getByRole('button', { name: 'New entry' }).click();
    await expect(page.getByLabel('Entry name', { exact: true })).toBeVisible();
  } finally {
    gate.release();
    if (other) await other.close();
  }
});

for (const kind of ['item', 'import'] as const) {
  test(`reconciling ${kind} fences the exact snapshot wrapping before decrypt`, async ({
    page,
  }) => {
    await setup(page);
    if (kind === 'import') {
      await addNamedEntry(page, 'Race backup entry', 'Synthetic race note');
      await page.getByRole('button', { name: 'Vault settings' }).click();
      const download = page.waitForEvent('download', { timeout: networkTimeout });
      await page.getByRole('button', { name: 'Download encrypted backup' }).click();
      const backup = await (await download).path();
      expect(backup).toBeTruthy();
      await page.getByLabel('Encrypted backup file').setInputFiles(backup!);
      await page.getByLabel('Backup master password or recovery key').fill(password);
    } else {
      await page.getByRole('button', { name: 'New entry' }).click();
      await page.getByLabel('Entry name', { exact: true }).fill('Race draft');
    }
    const before = await storedVault(page);
    let writes = 0;
    await page.route(itemWriteUrl, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      writes++;
      if (writes === 1) return route.abort('failed');
      await route.continue();
    });
    if (kind === 'item') {
      await page.getByRole('button', { name: 'Save entry', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Retry save' })).toBeVisible();
    } else {
      await page.getByRole('button', { name: 'Validate and import' }).click();
      await expect(page.getByRole('button', { name: 'Retry import' })).toBeVisible({
        timeout: networkTimeout,
      });
    }
    const gate = requestGate();
    let reads = 0;
    await page.route(metadataUrl, async (route) => {
      if (route.request().method() === 'GET' && ++reads === 2) await gate.hold();
      await route.continue();
    });
    await page.evaluate(() => {
      const tracked = window as unknown as { reconciliationDecrypts: number };
      tracked.reconciliationDecrypts = 0;
      const original = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (this: Worker, message: unknown, ...args: unknown[]) {
        if (message && typeof message === 'object' && 'request' in message) {
          const request = message.request;
          if (request && typeof request === 'object' && 'op' in request && request.op === 'decrypt')
            tracked.reconciliationDecrypts++;
        }
        return Reflect.apply(original, this, [message, ...args]);
      } as typeof Worker.prototype.postMessage;
    });
    try {
      await page
        .getByRole('button', {
          name: kind === 'item' ? 'Check save status' : 'Check import status',
        })
        .click();
      await gate.waitForRequest();
      const sessionResponse = await page.request.get('/api/session', { timeout: networkTimeout });
      expect(sessionResponse.status()).toBe(200);
      const session = (await sessionResponse.json()) as { identity: string };
      const changed = await page.request.put('/api/vault/wrappings', {
        headers: { [SESSION_HEADER]: session.identity, origin: fixtureOrigin },
        data: {
          vaultId: before.metadata.id,
          expectedVersion: before.metadata.wrappingVersion,
          bundle: before.metadata.bundle,
        },
        timeout: networkTimeout,
      });
      expect(changed.status()).toBe(200);
      gate.release();
      await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
      await expect(page.getByRole('status')).toContainText('Vault credentials changed');
      const decrypts = await page.evaluate(() => {
        const tracked = window as unknown as { reconciliationDecrypts: number };
        return tracked.reconciliationDecrypts;
      });
      expect(decrypts).toBe(0);
      await expect(page.getByRole('alert')).toHaveCount(0);
      await unlock(page);
      await page
        .getByRole('button', {
          name: kind === 'item' ? 'Check save status' : 'Check import status',
        })
        .click();
      if (kind === 'item')
        await expect(page.getByRole('status')).toContainText(
          'not saved: vault credentials changed',
        );
      else await expect(page.getByRole('alert')).toContainText('last entry was not imported');
      expect(writes).toBe(1);
    } finally {
      gate.release();
    }
  });
}

for (const trigger of [
  'manual lock',
  'same-bundle wrapper change',
  'worker failure',
  '429 then lock',
] as const) {
  test(`a final import receipt survives ${trigger} before the final refresh`, async ({ page }) => {
    await setup(page);
    await addNamedEntry(page, 'Final import entry', 'Synthetic final note');
    await addNamedEntry(page, 'Final import second entry', 'Synthetic second note');
    const before = await storedVault(page);
    await page.getByRole('button', { name: 'Vault settings' }).click();
    const download = page.waitForEvent('download', { timeout: networkTimeout });
    await page.getByRole('button', { name: 'Download encrypted backup' }).click();
    const backup = await (await download).path();
    expect(backup).toBeTruthy();
    await page.getByLabel('Encrypted backup file').setInputFiles(backup!);
    await page.getByLabel('Backup master password or recovery key').fill(password);
    const gate = requestGate();
    let writes = 0;
    let writeStatus = 0;
    let finalRead = true;
    await page.route(itemWriteUrl, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      writes++;
      const response = await route.fetch({ timeout: networkTimeout });
      writeStatus = response.status();
      await route.fulfill({ response });
    });
    await page.route(metadataUrl, async (route) => {
      if (writeStatus === 200 && finalRead && route.request().method() === 'GET') {
        finalRead = false;
        await gate.hold();
        if (trigger === '429 then lock')
          return route.fulfill({
            status: 429,
            headers: { 'Retry-After': '170' },
            json: { error: 'limited' },
          });
      }
      await route.continue().catch(() => {});
    });
    try {
      await page.getByRole('button', { name: 'Validate and import' }).click();
      await gate.waitForRequest();
      expect(writeStatus).toBe(200);
      expect(writes).toBe(2);
      await page.evaluate((failWorker) => {
        const tracked = window as unknown as {
          finalImportDecrypts: number;
          restoreFinalWorker: () => void;
        };
        tracked.finalImportDecrypts = 0;
        const original = Worker.prototype.postMessage;
        tracked.restoreFinalWorker = () => {
          Worker.prototype.postMessage = original;
        };
        Worker.prototype.postMessage = function (
          this: Worker,
          message: unknown,
          ...args: unknown[]
        ) {
          if (message && typeof message === 'object' && 'request' in message) {
            const request = message.request;
            if (
              request &&
              typeof request === 'object' &&
              'op' in request &&
              request.op === 'decrypt'
            ) {
              tracked.finalImportDecrypts++;
              if (failWorker) {
                queueMicrotask(() => this.dispatchEvent(new Event('error')));
                return;
              }
            }
          }
          return Reflect.apply(original, this, [message, ...args]);
        } as typeof Worker.prototype.postMessage;
      }, trigger === 'worker failure');
      if (trigger === 'manual lock') {
        await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
      } else if (trigger === 'same-bundle wrapper change') {
        const sessionResponse = await page.request.get('/api/session', { timeout: networkTimeout });
        const session = (await sessionResponse.json()) as { identity: string };
        const changed = await page.request.put('/api/vault/wrappings', {
          headers: { [SESSION_HEADER]: session.identity, origin: fixtureOrigin },
          data: {
            vaultId: before.metadata.id,
            expectedVersion: before.metadata.wrappingVersion,
            bundle: before.metadata.bundle,
          },
          timeout: networkTimeout,
        });
        expect(changed.status()).toBe(200);
      }
      gate.release();
      if (trigger === '429 then lock') {
        await expect(page.getByRole('alert')).toContainText('refresh failed');
        await expect(page.getByRole('alert')).toContainText('Wait 170 seconds');
        await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
      }
      await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
      if (trigger === 'same-bundle wrapper change')
        await expect(page.getByRole('status')).toContainText('Vault credentials changed');
      else if (trigger === 'worker failure')
        await expect(page.getByRole('status')).toContainText('Cryptographic worker failed');
      const decrypts = await page.evaluate(() => {
        const tracked = window as unknown as { finalImportDecrypts: number };
        return tracked.finalImportDecrypts;
      });
      expect(decrypts).toBe(trigger === 'worker failure' ? 1 : 0);
      await page.evaluate(() => {
        const tracked = window as unknown as { restoreFinalWorker: () => void };
        tracked.restoreFinalWorker();
      });
      await expect(page.getByRole('alert')).toHaveCount(0);
      await unlock(page);
      if (trigger === '429 then lock') {
        await expect(page.getByRole('alert')).toContainText('2 confirmed entries');
        await expect(page.getByRole('alert')).toContainText('Wait 170 seconds');
      } else {
        await expect(page.getByRole('alert')).toContainText('import entry committed');
      }
      await page.getByRole('button', { name: 'Check import status' }).click();
      await expect(page.getByRole('alert')).toContainText('2 confirmed entries');
      await expect(page.getByRole('alert')).toContainText('repeated imports create duplicates');
      expect((await storedVault(page)).items).toHaveLength(before.items.length + 2);
      expect(writes).toBe(2);
    } finally {
      gate.release();
    }
  });
}

test('an unknown item receipt survives the lock required by a new wrapper', async ({ page }) => {
  const replacement = 'new wrapper for unknown retry';
  await setup(page);
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill('Unknown wrapper entry');
  let requests = 0;
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    requests++;
    if (requests === 1) return route.abort('failed');
    await route.continue();
  });
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry save' })).toBeVisible();
  const other = await page.context().newPage();
  try {
    await other.goto('/');
    await unlock(other);
    await other.getByRole('button', { name: 'Vault settings' }).click();
    await other
      .getByLabel('Current master password or recovery key', { exact: true })
      .first()
      .fill(password);
    await other.getByLabel('New master password', { exact: true }).fill(replacement);
    await other.getByLabel('Confirm new master password', { exact: true }).fill(replacement);
    await other.getByRole('button', { name: 'Change master password', exact: true }).click();
    await expect(other.getByRole('status')).toContainText('master password was changed');
  } finally {
    await other.close();
    await page.bringToFront();
  }
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await unlock(page, replacement);
  await page.getByRole('button', { name: 'Check save status' }).click();
  await expect(page.getByRole('status')).toContainText('not saved: vault credentials changed');
  await expect(page.getByRole('button', { name: 'Retry save' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check save status' })).toHaveCount(0);
  expect(requests).toBe(1);
});

test('a pending deletion receipt reconciles the committed tombstone after lock', async ({
  page,
}) => {
  await setup(page);
  await addNamedEntry(page, 'Late deletion', 'Old note');
  const gate = requestGate();
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    await gate.hold();
    const response = await route.fetch({ timeout: networkTimeout });
    await route.fulfill({ response });
  });
  try {
    page.once('dialog', (dialog) => dialog.accept());
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await gate.waitForRequest();
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await unlock(page);
    const response = page.waitForResponse(
      (result) => itemWriteUrl(new URL(result.url())) && result.request().method() === 'PUT',
      { timeout: networkTimeout },
    );
    gate.release();
    expect((await response).status()).toBe(200);
    await expect(async () => {
      await page.getByRole('button', { name: 'Check save status' }).click();
      await expect(page.getByRole('status')).toContainText('Entry deleted.', { timeout: 1000 });
    }).toPass({ timeout: networkTimeout });
    expect((await storedVault(page)).items).toEqual([
      expect.objectContaining({ version: 2, data: null }),
    ]);
    await expect(page.locator('.entry-row')).toHaveCount(0);
  } finally {
    gate.release();
  }
});

test('a full tombstone snapshot resolves an uncommitted new-item receipt without retry', async ({
  page,
}) => {
  await setup(page);
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill('Capacity-blocked entry');
  const gate = requestGate();
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    await gate.hold();
    await route.abort('failed');
  });
  try {
    await page.getByRole('button', { name: 'Save entry', exact: true }).click();
    await gate.waitForRequest();
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await unlock(page);
    const tombstones = Array.from({ length: MAX_ITEMS }, (_, index) => ({
      id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
      version: 1,
      data: null,
    }));
    await page.route(itemPageUrl, async (route) => {
      const url = new URL(route.request().url());
      const after = url.searchParams.get('after') ?? '';
      const revision = Number(url.searchParams.get('revision'));
      const items = tombstones.filter((item) => item.id > after).slice(0, PAGE_SIZE);
      await route.fulfill({ status: 200, json: { revision, items } });
    });
    await page.getByRole('button', { name: 'Check save status' }).click();
    await expect(page.getByRole('status')).toContainText('not saved: the vault has reached');
    await expect(page.getByRole('button', { name: 'Retry save' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Check save status' })).toHaveCount(0);
  } finally {
    gate.release();
  }
});

for (const initiallyUnknown of [false, true]) {
  test(`a 429 ${initiallyUnknown ? 'retry retains earlier uncertainty' : 'first attempt is definitive'}`, async ({
    page,
  }) => {
    await setup(page);
    await page.getByRole('button', { name: 'New entry' }).click();
    await page.getByLabel('Entry name', { exact: true }).fill('Rate-limited entry');
    const attempts: string[] = [];
    const gate = requestGate();
    let saturated = false;
    let original: Promise<void> | undefined;
    let originalStatus = 0;
    let originalError: unknown;
    await page.route(metadataUrl, async (route) => {
      if (saturated && route.request().method() === 'GET')
        return route.fulfill({
          status: 429,
          headers: { 'Retry-After': '170' },
          json: { error: 'limited' },
        });
      await route.continue();
    });
    await page.route(itemWriteUrl, async (route) => {
      const request = route.request();
      if (request.method() !== 'PUT') return route.continue();
      const body = request.postData() ?? '';
      attempts.push(body);
      if (initiallyUnknown && attempts.length === 1) {
        const headers = {
          'content-type': 'application/json',
          origin: new URL(request.url()).origin,
          [SESSION_HEADER]: request.headers()[SESSION_HEADER.toLowerCase()],
        };
        original = (async () => {
          await gate.hold();
          const response = await page.request.put(request.url(), {
            headers,
            data: body,
            timeout: networkTimeout,
          });
          originalStatus = response.status();
          await response.dispose();
        })().catch((error: unknown) => {
          originalError = error;
        });
        return route.abort('failed');
      }
      saturated = true;
      await route.fulfill({
        status: 429,
        headers: { 'Retry-After': '170' },
        json: { error: 'limited' },
      });
    });
    try {
      await page.getByRole('button', { name: 'Save entry', exact: true }).click();
      if (!initiallyUnknown) {
        await expect(page.getByRole('status')).toContainText('Wait 170 seconds');
        await expect(page.getByRole('button', { name: 'Retry save' })).toHaveCount(0);
        await expect(page.getByLabel('Entry name', { exact: true })).toHaveValue(
          'Rate-limited entry',
        );
        return;
      }
      await expect(page.getByRole('button', { name: 'Retry save' })).toBeVisible();
      await page.getByRole('button', { name: 'Retry save' }).click();
      await expect(page.getByRole('status')).toContainText('original change may still commit');
      await expect(page.getByRole('status')).toContainText('Wait 170 seconds');
      await page.getByRole('button', { name: 'Check save status' }).click();
      await expect(page.getByRole('status')).toContainText('could not be confirmed');
      await expect(page.getByRole('status')).toContainText('Wait 170 seconds');
      await expect(page.getByRole('button', { name: 'Retry save' })).toBeVisible();
      await page.waitForTimeout(100);
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toBe(attempts[0]);
      gate.release();
      await original;
      expect(originalError).toBeUndefined();
      expect(originalStatus).toBe(200);
      saturated = false;
      await page.getByRole('button', { name: 'Sync', exact: false }).click();
      await expect(page.getByRole('status')).toContainText('Entry saved.');
      await expect(page.getByRole('button', { name: 'Retry save' })).toHaveCount(0);
      expect(attempts).toHaveLength(2);
    } finally {
      gate.release();
    }
  });
}

test('an Access login redirect locks the vault instead of following the redirect', async ({
  page,
}) => {
  await setup(page);
  await add(page);
  await page.route('**/api/vault', (route) =>
    route.fulfill({
      status: 302,
      headers: { Location: 'https://login.example.test/' },
      body: '',
    }),
  );
  await page.getByRole('button', { name: 'Sync', exact: false }).click();
  await expect(page.getByRole('heading', { name: 'Connect to your vault' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Your authenticated session ended.');
  await expect(page.locator('.entry-row')).toHaveCount(0);
});

test('switching fixture accounts with a dirty new draft cannot write it to the other vault', async ({
  page,
}) => {
  const other = await provisionOtherAccount(page, 'populated');
  const firstUser = crypto.randomUUID();
  await setup(page, firstUser);
  await addNamedEntry(page, 'First account entry', 'First account secret');
  const firstBefore = await storedVault(page);

  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill('Unsaved private draft');
  await page.getByLabel('Notes', { exact: true }).fill('Must not cross accounts');
  await setFixtureUser(page, other.user);
  // Submit directly, without a preceding sync that might otherwise detect the switch.
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await expect(page.getByRole('status')).toBeVisible();
  await expect(page.getByLabel('Notes', { exact: true })).toHaveCount(0);
  await expect(page.locator('.entry-row')).toHaveCount(0);
  expect(await storedVault(page)).toEqual(other.vault);

  // A fresh page bootstraps the newly authenticated account, which remains readable.
  await page.reload();
  await unlock(page);
  await expect(page.locator('.entry-row')).toHaveCount(1);
  await expect(page.locator('.entry-row').first()).toContainText('Other account entry');
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await setFixtureUser(page, firstUser);
  expect(await storedVault(page)).toEqual(firstBefore);
  await page.reload();
  await unlock(page);
  await expect(page.locator('.entry-row')).toHaveCount(1);
  await expect(page.locator('.entry-row').first()).toContainText('First account entry');
});

for (const state of ['empty', 'tombstone'] as const) {
  test(`a ${state} snapshot for another vault cannot be refreshed with the current key`, async ({
    page,
  }) => {
    const other = await provisionOtherAccount(page, state);
    await setup(page);
    await addNamedEntry(page, 'Original vault entry', 'Original vault secret');
    const before = await storedVault(page);
    expect(before.metadata.id).not.toBe(other.vault.metadata.id);

    // Supply genuine metadata and records from the other fixture account. A
    // tombstone-only page, like an empty page, has no ciphertext to fail GCM
    // decryption, so the vault identity must be checked independently.
    let servedOtherMetadata = false;
    await page.route(metadataUrl, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      servedOtherMetadata = true;
      await route.fulfill({ json: other.vault.metadata });
    });
    await page.route(itemPageUrl, (route) =>
      route.fulfill({
        json: { revision: other.vault.metadata.revision, items: other.vault.items },
      }),
    );
    await page.getByRole('button', { name: 'Sync', exact: false }).click();
    await expect.poll(() => servedOtherMetadata, { timeout: networkTimeout }).toBe(true);
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await expect(page.getByRole('status')).toBeVisible();
    await expect(page.locator('.entry-row')).toHaveCount(0);
    expect(await storedVault(page)).toEqual(before);

    await page.unroute(metadataUrl);
    await page.unroute(itemPageUrl);
    await page.reload();
    await unlock(page);
    await expect(page.locator('.entry-row')).toHaveCount(1);
    await expect(page.locator('.entry-row').first()).toContainText('Original vault entry');
  });
}

for (const state of ['empty', 'tombstone'] as const) {
  test(`a ${state} snapshot with the same vault ID but a different key bundle locks`, async ({
    page,
  }) => {
    const other = await provisionOtherAccount(page, state);
    await setup(page);
    await addNamedEntry(page, 'Original same-ID entry', 'Original same-ID secret');
    const before = await storedVault(page);
    // Produce a real, independently keyed bundle authenticated to the *same*
    // vault ID. Empty pages and tombstones cannot expose a key mismatch via GCM.
    const foreignBundle = (await initialize(password, before.metadata.id)).bundle;
    expect(foreignBundle).not.toEqual(before.metadata.bundle);
    const foreignMetadata = {
      ...before.metadata,
      revision: other.vault.metadata.revision,
      bundle: foreignBundle,
    };
    let servedForeignMetadata = false;
    await page.route(metadataUrl, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      servedForeignMetadata = true;
      await route.fulfill({ json: foreignMetadata });
    });
    await page.route(itemPageUrl, (route) =>
      route.fulfill({ json: { revision: foreignMetadata.revision, items: other.vault.items } }),
    );

    await page.getByRole('button', { name: 'Sync', exact: false }).click();
    await expect.poll(() => servedForeignMetadata, { timeout: networkTimeout }).toBe(true);
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await expect(page.locator('.entry-row')).toHaveCount(0);
    await expect(page.getByLabel('Notes', { exact: true })).toHaveCount(0);
    expect(await storedVault(page)).toEqual(before);

    await page.unroute(metadataUrl);
    await page.unroute(itemPageUrl);
    await page.reload();
    await unlock(page);
    await expect(page.locator('.entry-row').first()).toContainText('Original same-ID entry');
  });
}

test('dirty draft metadata-only sync rejects a different key bundle for the same vault', async ({
  page,
}) => {
  await page.clock.install();
  await setup(page);
  await addNamedEntry(page, 'Original dirty entry', 'Saved contents');
  const before = await storedVault(page);
  const foreignBundle = (await initialize(password, before.metadata.id)).bundle;
  expect(foreignBundle).not.toEqual(before.metadata.bundle);
  await page.getByLabel('Notes', { exact: true }).fill('Private unsaved draft');

  let servedForeignMetadata = false;
  await page.route(metadataUrl, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    servedForeignMetadata = true;
    await route.fulfill({ json: { ...before.metadata, bundle: foreignBundle } });
  });
  await page.clock.fastForward(60_000);
  await expect.poll(() => servedForeignMetadata, { timeout: networkTimeout }).toBe(true);
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await expect(page.getByLabel('Notes', { exact: true })).toHaveCount(0);
  await expect(page.locator('.entry-row')).toHaveCount(0);
  expect(await storedVault(page)).toEqual(before);
  await page.unroute(metadataUrl);
  await page.clock.resume();
  await unlock(page);
  await expect(page.locator('.entry-row').first()).toContainText('Original dirty entry');
});

test('a lost save response is verified without duplicating a successfully stored entry', async ({
  page,
}) => {
  await setup(page);
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill('Verified after lost response');
  await page.getByLabel('Notes', { exact: true }).fill('Original saved content');
  let firstWrite = true;
  let committedStatus = 0;
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT' || !firstWrite) return route.continue();
    firstWrite = false;
    const response = await route.fetch({ timeout: networkTimeout });
    committedStatus = response.status();
    // The fixture committed the write; the browser sees only a transport failure.
    await route.abort('failed');
  });

  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect.poll(() => committedStatus, { timeout: networkTimeout }).toBe(200);
  await expect(page.getByRole('status')).toContainText('Entry saved.');
  await expect(page.locator('.entry-row')).toHaveCount(1);
  expect((await storedVault(page)).items).toEqual([expect.objectContaining({ version: 1 })]);
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue('Original saved content');

  // A normal subsequent edit updates the same record rather than creating another.
  await page.getByLabel('Notes', { exact: true }).fill('Subsequent normal edit');
  await Promise.all([
    page.waitForResponse(
      (response) =>
        itemWriteUrl(new URL(response.url())) &&
        response.request().method() === 'PUT' &&
        response.status() === 200,
      { timeout: networkTimeout },
    ),
    page.getByRole('button', { name: 'Save entry', exact: true }).click(),
  ]);
  await expect(page.getByRole('status')).toContainText('Entry saved.');
  expect((await storedVault(page)).items).toEqual([expect.objectContaining({ version: 2 })]);
});

test('a lost create response followed by another tab update exposes a conflict', async ({
  page,
  context,
}) => {
  await setup(page);
  const other = await context.newPage();
  await other.bringToFront();
  await other.goto('/');
  await unlock(other);
  await page.bringToFront();
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill('Concurrent lost-response entry');
  await page.getByLabel('Notes', { exact: true }).fill('First tab private draft');

  const gate = requestGate();
  let committedStatus = 0;
  let firstWrite = true;
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT' || !firstWrite) return route.continue();
    firstWrite = false;
    const response = await route.fetch({ timeout: networkTimeout });
    committedStatus = response.status();
    await gate.hold();
    await route.abort('failed');
  });
  try {
    await page.getByRole('button', { name: 'Save entry', exact: true }).click();
    await gate.waitForRequest();
    expect(committedStatus).toBe(200);
    expect((await storedVault(page)).items).toEqual([expect.objectContaining({ version: 1 })]);
    await other.bringToFront();
    await other.getByRole('button', { name: 'Sync', exact: false }).click();
    await expect(other.locator('.entry-row')).toHaveCount(1);
    await other.locator('.entry-row').first().click();
    await other.getByLabel('Notes', { exact: true }).fill('Later change from second tab');
    await other.getByRole('button', { name: 'Save entry', exact: true }).click();
    await expect(other.getByRole('status')).toContainText('Entry saved.');
    expect((await storedVault(page)).items).toEqual([expect.objectContaining({ version: 2 })]);
    await page.bringToFront();
  } finally {
    gate.release();
  }

  await expect(page.locator('.conflict')).toBeVisible();
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue('First tab private draft');
  await expect(page.getByRole('button', { name: 'Save entry', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Load latest', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('The earlier save remains unconfirmed.');
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue(
    'Later change from second tab',
  );
  await page.getByLabel('Notes', { exact: true }).fill('Reviewed and saved');
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Entry saved.');
  expect((await storedVault(page)).items).toEqual([expect.objectContaining({ version: 3 })]);
});

test('a failed refresh after a save conflict keeps the draft blocked until it can be reviewed', async ({
  page,
  context,
}) => {
  await setup(page);
  await addNamedEntry(page, 'Conflict entry', 'Initial content');
  const other = await context.newPage();
  await other.bringToFront();
  await other.goto('/');
  await unlock(other);
  await other.locator('.entry-row').first().click();
  await page.bringToFront();
  await page.getByLabel('Notes', { exact: true }).fill('First tab unsaved draft');
  await other.bringToFront();
  await other.getByLabel('Notes', { exact: true }).fill('Second tab accepted version');
  await page.bringToFront();

  const gate = requestGate();
  let firstWrite = true;
  let writeStatus = 0;
  let failRefresh = false;
  let refreshFailed = false;
  await page.route(metadataUrl, async (route) => {
    if (route.request().method() === 'GET' && failRefresh) {
      failRefresh = false;
      refreshFailed = true;
      return route.fulfill({ status: 503, json: { error: 'Fixture refresh failure' } });
    }
    await route.continue();
  });
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT' || !firstWrite) return route.continue();
    firstWrite = false;
    await gate.hold();
    const response = await route.fetch({ timeout: networkTimeout });
    writeStatus = response.status();
    failRefresh = writeStatus === 409;
    await route.fulfill({ response });
  });
  try {
    await page.getByRole('button', { name: 'Save entry', exact: true }).click();
    await gate.waitForRequest();
    await other.bringToFront();
    await other.getByRole('button', { name: 'Save entry', exact: true }).click();
    await expect(other.getByRole('status')).toContainText('Entry saved.');
    await page.bringToFront();
  } finally {
    gate.release();
  }
  await expect.poll(() => writeStatus, { timeout: networkTimeout }).toBe(409);
  await expect.poll(() => refreshFailed, { timeout: networkTimeout }).toBe(true);
  await expect(page.getByRole('status')).toContainText(/refresh failed/i);
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue('First tab unsaved draft');
  await expect(page.getByRole('button', { name: 'Save entry', exact: true })).toBeDisabled();
  expect((await storedVault(page)).items).toEqual([expect.objectContaining({ version: 2 })]);

  await page.getByRole('button', { name: 'Check save status', exact: true }).click();
  await expect(page.locator('.conflict')).toBeVisible();
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue('First tab unsaved draft');
  await expect(page.getByRole('button', { name: 'Save entry', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Load latest', exact: true }).click();
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue(
    'Second tab accepted version',
  );
  await page.getByLabel('Notes', { exact: true }).fill('Reviewed second tab version');
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Entry saved.');
  expect((await storedVault(page)).items).toEqual([expect.objectContaining({ version: 3 })]);
});

test('a committed save with a failed refresh is not blindly retried', async ({ page }) => {
  await setup(page);
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill('Committed before refresh failure');
  await page.getByLabel('Notes', { exact: true }).fill('Draft to reconcile');
  let firstWrite = true;
  let writeStatus = 0;
  let failRefresh = false;
  let refreshFailed = false;
  await page.route(metadataUrl, async (route) => {
    if (route.request().method() === 'GET' && failRefresh) {
      failRefresh = false;
      refreshFailed = true;
      return route.fulfill({ status: 503, json: { error: 'Fixture refresh failure' } });
    }
    await route.continue();
  });
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT' || !firstWrite) return route.continue();
    firstWrite = false;
    const response = await route.fetch({ timeout: networkTimeout });
    writeStatus = response.status();
    failRefresh = writeStatus === 200;
    await route.fulfill({ response });
  });
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect.poll(() => writeStatus, { timeout: networkTimeout }).toBe(200);
  await expect.poll(() => refreshFailed, { timeout: networkTimeout }).toBe(true);
  await expect(page.getByRole('status')).toContainText(/refresh failed/i);
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue('Draft to reconcile');
  await expect(page.getByRole('button', { name: 'Save entry', exact: true })).toBeDisabled();
  expect((await storedVault(page)).items).toEqual([expect.objectContaining({ version: 1 })]);

  await page.getByRole('button', { name: 'Check save status', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Entry saved.');
  await expect(page.locator('.entry-row')).toHaveCount(1);
  await page.getByLabel('Notes', { exact: true }).fill('Safe follow-up edit');
  await Promise.all([
    page.waitForResponse(
      (response) =>
        itemWriteUrl(new URL(response.url())) &&
        response.request().method() === 'PUT' &&
        response.status() === 200,
      { timeout: networkTimeout },
    ),
    page.getByRole('button', { name: 'Save entry', exact: true }).click(),
  ]);
  await expect(page.getByRole('status')).toContainText('Entry saved.');
  expect((await storedVault(page)).items).toEqual([expect.objectContaining({ version: 2 })]);
});

for (const outcome of [
  'lost response with readable status',
  'lost response with failed status',
  'success response with failed refresh',
] as const) {
  test(`credential rotation: ${outcome}`, async ({ page }) => {
    const replacement = 'replacement uncertain rotation password';
    await setup(page);
    await addNamedEntry(page, 'Rotation entry', 'Rotation keeps this secret');
    const before = await storedVault(page);
    await page.getByRole('button', { name: 'Vault settings' }).click();
    await page
      .getByLabel('Current master password or recovery key', { exact: true })
      .first()
      .fill(password);
    await page.getByLabel('New master password', { exact: true }).fill(replacement);
    await page.getByLabel('Confirm new master password', { exact: true }).fill(replacement);

    let committedStatus = 0;
    let failRefresh = false;
    let refreshFailed = false;
    await page.route(metadataUrl, async (route) => {
      if (route.request().method() === 'GET' && failRefresh) {
        failRefresh = false;
        refreshFailed = true;
        return route.fulfill({ status: 503, json: { error: 'Fixture status failure' } });
      }
      await route.continue();
    });
    await page.route(wrappingUrl, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      const response = await route.fetch({ timeout: networkTimeout });
      committedStatus = response.status();
      failRefresh = outcome !== 'lost response with readable status' && committedStatus === 200;
      if (outcome === 'success response with failed refresh') await route.fulfill({ response });
      else await route.abort('failed');
    });
    await page.getByRole('button', { name: 'Change master password', exact: true }).click();
    await expect.poll(() => committedStatus, { timeout: networkTimeout }).toBe(200);

    if (outcome !== 'lost response with readable status') {
      await expect.poll(() => refreshFailed, { timeout: networkTimeout }).toBe(true);
      if (outcome === 'lost response with failed status') {
        await expect(page.getByRole('alert')).toContainText(/unconfirmed|may have committed/i);
        await expect(page.getByRole('alert')).toContainText(/old and new credentials/i);
      } else {
        await expect(page.getByRole('alert')).toContainText(/changed.*refresh failed/i);
      }
      await expect(
        page.getByRole('button', { name: 'Change master password', exact: true }),
      ).toBeDisabled();
      const after = await storedVault(page);
      expect(after.metadata.wrappingVersion).toBe(before.metadata.wrappingVersion + 1);
      expect(after.items).toEqual(before.items);
      if (outcome === 'lost response with failed status') {
        await page.getByRole('button', { name: 'Check credential change', exact: true }).click();
        await expect(page.getByRole('status')).toContainText(/confirmed/i);
      } else {
        await page.getByRole('button', { name: 'Sync', exact: false }).click();
        await expect(page.getByRole('status')).toContainText('Vault synchronized.');
      }
    } else {
      await expect(page.getByRole('status')).toContainText(/confirmed/i);
    }
    await expect(
      page.getByRole('button', { name: 'Change master password', exact: true }),
    ).toBeEnabled();
    const after = await storedVault(page);
    expect(after.metadata.wrappingVersion).toBe(before.metadata.wrappingVersion + 1);
    expect(after.items).toEqual(before.items);

    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Unlock vault' }).click();
    await expect(page.getByRole('status')).toContainText('Cryptographic operation failed');
    await unlock(page, replacement);
    await expect(page.locator('.entry-row')).toHaveCount(1);
    await expect(page.locator('.entry-row').first()).toContainText('Rotation entry');
  });
}

test('credential confirmation requires a full fresh item snapshot before reporting synchronization', async ({
  page,
}) => {
  const replacement = 'replacement concurrent rotation password';
  await setup(page);
  await addNamedEntry(page, 'Concurrent record', 'Old note');
  await page.getByRole('button', { name: 'Vault settings' }).click();
  await page
    .getByLabel('Current master password or recovery key', { exact: true })
    .first()
    .fill(password);
  await page.getByLabel('New master password', { exact: true }).fill(replacement);
  await page.getByLabel('Confirm new master password', { exact: true }).fill(replacement);
  let failMetadata = false;
  await page.route(metadataUrl, async (route) => {
    if (route.request().method() === 'GET' && failMetadata) {
      failMetadata = false;
      return route.fulfill({ status: 503, json: { error: 'Fixture refresh failure' } });
    }
    await route.continue();
  });
  await page.route(wrappingUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    const response = await route.fetch({ timeout: networkTimeout });
    if (response.status() === 200) failMetadata = true;
    await route.fulfill({ response });
  });
  await page.getByRole('button', { name: 'Change master password', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText(/changed.*refresh failed/i);

  const other = await page.context().newPage();
  try {
    await other.goto('/');
    await unlock(other, replacement);
    await other.locator('.entry-row').first().click();
    await other.getByLabel('Notes', { exact: true }).fill('New concurrent note');
    await other.getByRole('button', { name: 'Save entry', exact: true }).click();
    await expect(other.getByRole('status')).toContainText('Entry saved.');
  } finally {
    await other.close();
    await page.bringToFront();
  }
  await expect(page.getByRole('heading', { name: 'Vault settings' })).toBeVisible();
  let failPage = true;
  await page.route(itemPageUrl, async (route) => {
    if (route.request().method() === 'GET' && failPage) {
      failPage = false;
      return route.fulfill({ status: 503, json: { error: 'Fixture page failure' } });
    }
    await route.continue();
  });
  await page.getByRole('button', { name: 'Check credential change' }).click();
  await expect(page.getByRole('alert')).toContainText(/confirmed.*refresh failed/i);
  await expect(page.getByRole('status')).not.toContainText('Vault synchronized.');
  await expect(
    page.getByRole('button', { name: 'Change master password', exact: true }),
  ).toBeDisabled();

  await page.getByRole('button', { name: 'Check credential change' }).click();
  await expect(page.getByRole('status')).toContainText('Vault synchronized.');
  await page.getByRole('button', { name: 'All entries' }).click();
  await page.locator('.entry-row').first().click();
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue('New concurrent note');
});

for (const delay of [299_000, 301_000]) {
  test(`a gated unlock completing after ${delay / 1000} seconds respects the inactivity deadline`, async ({
    page,
  }) => {
    const start = new Date('2030-01-01T00:00:00.000Z');
    await page.clock.install({ time: start });
    await page.clock.pauseAt(new Date(start.getTime() + 60_000));
    await setup(page);
    await addNamedEntry(page, 'Delayed unlock entry', 'Still encrypted while locked');
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();

    const gate = requestGate();
    let firstPage = true;
    let responseStatus = 0;
    let delivered = false;
    await page.route(itemPageUrl, async (route) => {
      if (route.request().method() !== 'GET' || !firstPage) return route.continue();
      firstPage = false;
      // Wait only after the fixture has produced a valid snapshot response.
      const response = await route.fetch({ timeout: networkTimeout });
      responseStatus = response.status();
      await gate.hold();
      await route.fulfill({ response }).catch(() => {});
      delivered = true;
    });
    try {
      await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Unlock vault' }).click();
      await gate.waitForRequest();
      expect(responseStatus).toBe(200);
      await page.clock.fastForward(delay);
    } finally {
      gate.release();
    }
    await expect.poll(() => delivered, { timeout: networkTimeout }).toBe(true);
    if (delay < 300_000) {
      await expect(page.getByRole('heading', { name: 'Your vault', exact: true })).toBeVisible();
      await expect(page.locator('.entry-row')).toHaveCount(1);
    } else {
      await expect(page.getByRole('status')).toContainText(/five minutes|inactivity/i);
      await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Unlock vault' })).toBeEnabled();
      await expect(page.locator('.entry-row')).toHaveCount(0);
      await expect(page.getByLabel('Notes', { exact: true })).toHaveCount(0);

      // A fresh, intentional unlock still works after the stale response arrives.
      await unlock(page);
      await expect(page.locator('.entry-row')).toHaveCount(1);
    }
  });
}

test('a gated unlock cannot reveal secrets after the wall clock jumps past inactivity', async ({
  page,
}) => {
  const start = new Date('2030-01-01T00:00:00.000Z');
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 60_000));
  await setup(page);
  await addNamedEntry(page, 'Wall clock secret entry', 'Wall clock private notes');
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();

  const gate = requestGate();
  let delivered = false;
  let responseStatus = 0;
  await page.route(itemPageUrl, async (route) => {
    const response = await route.fetch({ timeout: networkTimeout });
    responseStatus = response.status();
    await gate.hold();
    await route.fulfill({ response }).catch(() => {});
    delivered = true;
  });
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-clock-probe', 'pending');
    document.documentElement.setAttribute('data-secret-revealed', 'no');
    setTimeout(() => document.documentElement.setAttribute('data-clock-probe', 'fired'), 1_000);
    new MutationObserver(() => {
      const text = document.body.textContent ?? '';
      const values = Array.from(document.querySelectorAll('input, textarea')).map(
        (element) => (element as HTMLInputElement | HTMLTextAreaElement).value,
      );
      if (
        text.includes('Wall clock secret entry') ||
        values.some((value) => value.includes('Wall clock private notes'))
      ) {
        document.documentElement.setAttribute('data-secret-revealed', 'yes');
      }
    }).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });
  });
  try {
    await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Unlock vault' }).click();
    await gate.waitForRequest();
    expect(responseStatus).toBe(200);
    const now = await page.evaluate(() => Date.now());
    await page.clock.setSystemTime(new Date(now + 301_000));
    await expect(page.locator('html')).toHaveAttribute('data-clock-probe', 'pending');
  } finally {
    gate.release();
  }
  await expect.poll(() => delivered, { timeout: networkTimeout }).toBe(true);
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText(/five minutes|inactivity/i);
  await expect(page.locator('.entry-row')).toHaveCount(0);
  await expect(page.getByLabel('Notes', { exact: true })).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('data-clock-probe', 'pending');
  await expect(page.locator('html')).toHaveAttribute('data-secret-revealed', 'no');
  await page.unroute(itemPageUrl);
  await unlock(page);
  await expect(page.locator('.entry-row').first()).toContainText('Wall clock secret entry');
});

test('same-account sync preserves a new dirty draft and allows it to be saved', async ({
  page,
}) => {
  await setup(page);
  await addNamedEntry(page, 'Existing account entry', 'Existing account secret');
  const before = await storedVault(page);
  await page.getByRole('button', { name: 'New entry' }).click();
  await page.getByLabel('Entry name', { exact: true }).fill('New same-account entry');
  await page.getByLabel('Notes', { exact: true }).fill('Unsaved same-account draft');

  await page.getByRole('button', { name: 'Sync', exact: false }).click();
  await expect(page.getByRole('status')).toContainText('Vault synchronized.');
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue('Unsaved same-account draft');
  expect(await storedVault(page)).toEqual(before);
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Entry saved.');
  await expect(page.locator('.entry-row')).toHaveCount(2);
  expect((await storedVault(page)).items.map((item) => item.version)).toEqual([1, 1]);
});

test('retrying an uncommitted item write reuses its exact encrypted request', async ({ page }) => {
  await setup(page);
  await addNamedEntry(page, 'Retry item', 'Original item notes');
  const before = await storedVault(page);
  await page.getByLabel('Notes', { exact: true }).fill('Edited once before the lost request');
  const attempts = await loseFirstWrite(page, itemWriteUrl);

  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry save', exact: true })).toBeEnabled({
    timeout: networkTimeout,
  });
  expect(attempts).toHaveLength(1);
  expect(await storedVault(page)).toEqual(before);
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue(
    'Edited once before the lost request',
  );

  await page.getByRole('button', { name: 'Retry save', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Entry saved.');
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(attempts[0].path).toBe(`/api/vault/items/${before.items[0].id}`);
  const body = JSON.parse(attempts[0].body!) as {
    vaultId: string;
    expectedVersion: number;
    expectedWrappingVersion: number;
    data: { algorithm: string; ciphertext: string };
  };
  expect(body.vaultId).toBe(before.metadata.id);
  expect(body.expectedVersion).toBe(1);
  expect(body.expectedWrappingVersion).toBe(before.metadata.wrappingVersion);
  expect(body.data.algorithm).toBe('AES-256-GCM');
  expect(body.data.ciphertext).toEqual(expect.any(String));
  expect((await storedVault(page)).items).toEqual([expect.objectContaining({ version: 2 })]);
});

test('retrying an uncommitted credential change reuses its exact wrapping', async ({ page }) => {
  const replacement = 'credential retry replacement password';
  await setup(page);
  await addNamedEntry(page, 'Credential retry entry', 'Still decryptable');
  const before = await storedVault(page);
  await page.getByRole('button', { name: 'Vault settings' }).click();
  await page
    .getByLabel('Current master password or recovery key', { exact: true })
    .first()
    .fill(password);
  await page.getByLabel('New master password', { exact: true }).fill(replacement);
  await page.getByLabel('Confirm new master password', { exact: true }).fill(replacement);
  const attempts = await loseFirstWrite(page, wrappingUrl);

  await page.getByRole('button', { name: 'Change master password', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Retry credential change', exact: true }),
  ).toBeEnabled({ timeout: networkTimeout });
  expect(attempts).toHaveLength(1);
  expect(await storedVault(page)).toEqual(before);
  await page.getByRole('button', { name: 'Retry credential change', exact: true }).click();
  await expect(page.getByRole('status')).toContainText(/confirmed|changed/i);
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  const body = JSON.parse(attempts[0].body!) as {
    vaultId: string;
    expectedVersion: number;
    bundle: unknown;
  };
  expect(body.vaultId).toBe(before.metadata.id);
  expect(body.expectedVersion).toBe(before.metadata.wrappingVersion);
  expect(body.bundle).toBeTruthy();
  const after = await storedVault(page);
  expect(after.metadata.wrappingVersion).toBe(before.metadata.wrappingVersion + 1);
  expect(after.items).toEqual(before.items);

  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await unlock(page, replacement);
  await expect(page.locator('.entry-row')).toHaveCount(1);
});

test('a rejected credential retry does not discard a delayed original write', async ({ page }) => {
  const start = new Date('2030-01-01T00:00:00.000Z');
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 60_000));
  const replacement = 'delayed original credential password';
  await setup(page);
  await addNamedEntry(page, 'Delayed credential entry', 'Still decryptable');
  const before = await storedVault(page);
  await page.getByRole('button', { name: 'Vault settings' }).click();
  await page
    .getByLabel('Current master password or recovery key', { exact: true })
    .first()
    .fill(password);
  await page.getByLabel('New master password', { exact: true }).fill(replacement);
  await page.getByLabel('Confirm new master password', { exact: true }).fill(replacement);

  const gate = requestGate();
  const syncGate = requestGate();
  let holdSyncRead = false;
  let saturated = false;
  const attempts: { path: string; body: string | null }[] = [];
  const reads: FixtureVault['metadata'][] = [];
  let original: Promise<void> | undefined;
  let originalStatus = 0;
  let originalError: unknown;
  let retryStatus = 0;
  let submittedBundle: unknown;
  await page.route(metadataUrl, async (route) => {
    if (route.request().method() !== 'GET' || attempts.length === 0) return route.continue();
    if (saturated)
      return route.fulfill({
        status: 429,
        headers: { 'Retry-After': '170' },
        json: { error: 'Rate limited' },
      });
    const response = await route.fetch({ timeout: networkTimeout });
    if (response.ok()) reads.push((await response.json()) as FixtureVault['metadata']);
    if (holdSyncRead) {
      holdSyncRead = false;
      await syncGate.hold();
    }
    await route.fulfill({ response });
  });
  await page.route(wrappingUrl, async (route) => {
    const request = route.request();
    if (request.method() !== 'PUT') return route.continue();
    attempts.push({ path: new URL(request.url()).pathname, body: request.postData() });
    if (attempts.length === 1) {
      const body = request.postData()!;
      const headers = {
        'content-type': 'application/json',
        origin: new URL(request.url()).origin,
        [SESSION_HEADER]: request.headers()[SESSION_HEADER.toLowerCase()],
      };
      // The browser sees a lost response; the original bytes remain queued
      // independently and only reach the fixture after the retry is rejected.
      original = (async () => {
        await gate.hold();
        const response = await page.request.put(request.url(), {
          headers,
          data: body,
          timeout: networkTimeout,
        });
        originalStatus = response.status();
        await response.dispose();
      })().catch((error: unknown) => {
        originalError = error;
      });
      return route.abort('failed');
    }
    if (attempts.length === 2 || saturated) {
      saturated = true;
      retryStatus = 429;
      return route.fulfill({
        status: retryStatus,
        headers: { 'Retry-After': '170' },
        json: { error: 'Rate limited' },
      });
    }
    await route.continue();
  });

  try {
    await page.getByRole('button', { name: 'Change master password', exact: true }).click();
    await gate.waitForRequest();
    await expect(
      page.getByRole('button', { name: 'Retry credential change', exact: true }),
    ).toBeEnabled({ timeout: networkTimeout });
    expect(reads).toContainEqual(before.metadata);
    expect(await storedVault(page)).toEqual(before);

    await page.getByRole('button', { name: 'Retry credential change', exact: true }).click();
    await expect.poll(() => retryStatus, { timeout: networkTimeout }).toBe(429);
    await expect(page.getByRole('alert')).toContainText(/original.*may still commit/i);
    await expect(page.getByRole('alert')).toContainText(/both old and new credentials/i);
    await expect(page.getByRole('alert')).toContainText('Wait 170 seconds');
    await page.getByRole('button', { name: 'Check credential change', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText(/unconfirmed/i);
    await expect(page.getByRole('alert')).toContainText('Wait 170 seconds');
    await expect(
      page.getByRole('button', { name: 'Check credential change', exact: true }),
    ).toBeEnabled();
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    const body = JSON.parse(attempts[0].body!) as {
      vaultId: string;
      expectedVersion: number;
      bundle: unknown;
    };
    expect(body.vaultId).toBe(before.metadata.id);
    expect(body.expectedVersion).toBe(before.metadata.wrappingVersion);
    expect(body.bundle).toBeTruthy();
    submittedBundle = body.bundle;
    expect(await storedVault(page)).toEqual(before);
  } finally {
    gate.release();
    if (original) await original;
  }
  expect(originalError).toBeUndefined();
  expect(originalStatus).toBe(200);
  saturated = false;
  const after = await storedVault(page);
  expect(after.metadata.id).toBe(before.metadata.id);
  expect(after.metadata.wrappingVersion).toBe(before.metadata.wrappingVersion + 1);
  expect(after.metadata.bundle).toEqual(submittedBundle);
  expect(after.metadata.bundle).not.toEqual(before.metadata.bundle);
  const beforeBundle = bundleSchema.parse(before.metadata.bundle);
  const afterBundle = bundleSchema.parse(after.metadata.bundle);
  expect(afterBundle.recovery).toEqual(beforeBundle.recovery);
  expect(after.items).toEqual(before.items);
  expect(JSON.stringify(after.items)).not.toContain('Delayed credential entry');
  expect(JSON.stringify(after.items)).not.toContain('Still decryptable');
  await expect(page.getByRole('alert')).toContainText(/unconfirmed|may.*commit/i);
  const readsBeforeCheck = reads.length;
  const sync = page.getByRole('button', { name: 'Sync', exact: false });
  await sync.click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(sync).toBeEnabled({ timeout: networkTimeout });
  expect(reads.slice(readsBeforeCheck)).toContainEqual(after.metadata);
  await expect(page.getByRole('status')).toContainText(/change was confirmed\./i);
  await expect(
    page.getByRole('button', { name: 'Check credential change', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Change master password', exact: true }),
  ).toBeEnabled();

  // A periodic sync can clear a confirmation notice. Verify the committed state
  // again while that sync is in flight rather than relying on transient text.
  const readsBeforeSync = reads.length;
  holdSyncRead = true;
  try {
    await page.clock.fastForward(60_000);
    await syncGate.waitForRequest();
    await expect(sync).toBeDisabled();
    expect(reads.slice(readsBeforeSync)).toContainEqual(after.metadata);
    await expect(page.getByRole('status')).toHaveText('');
  } finally {
    syncGate.release();
  }
  await expect(sync).toBeEnabled({ timeout: networkTimeout });
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('status')).toHaveText('');
  expect(attempts).toHaveLength(2);
  expect(await storedVault(page)).toEqual(after);
  await page.clock.resume();
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await unlock(page, replacement);
  await expect(page.locator('.entry-row').first()).toContainText('Delayed credential entry');
  await page.locator('.entry-row').first().click();
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue('Still decryptable');
});

test('retrying an uncommitted vault creation reuses the id, key wrapping, and recovery key', async ({
  page,
}) => {
  await setFixtureUser(page, crypto.randomUUID());
  await page.goto('/');
  await page.getByLabel('Master password', { exact: true }).fill(password);
  await page.getByLabel('Confirm master password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Set up your vault' }).click();
  const recovery = await page.locator('.recovery-secret').textContent();
  expect(recovery).toBeTruthy();
  await page.getByLabel('I saved my recovery key securely.').check();
  const attempts = await loseFirstWrite(page, metadataUrl, 'POST');

  await page.getByRole('button', { name: 'Create my vault' }).click();
  await expect(page.getByRole('button', { name: 'Retry vault creation', exact: true })).toBeEnabled(
    {
      timeout: networkTimeout,
    },
  );
  expect(attempts).toHaveLength(1);
  await expect(page.locator('.recovery-secret')).toHaveText(recovery!);
  const sessionResponse = await page.request.get('/api/session', { timeout: networkTimeout });
  expect(sessionResponse.status()).toBe(200);
  const session = (await sessionResponse.json()) as { identity: string };
  const absent = await page.request.get('/api/vault', {
    headers: { [SESSION_HEADER]: session.identity },
    timeout: networkTimeout,
  });
  expect(absent.status()).toBe(200);
  expect(await absent.json()).toBeNull();

  await page.getByRole('button', { name: 'Retry vault creation', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your vault', exact: true })).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  const body = JSON.parse(attempts[0].body!) as { id: string; bundle: unknown };
  const stored = await storedVault(page);
  expect(stored.metadata.id).toBe(body.id);
  expect(stored.metadata.bundle).toEqual(body.bundle);
  expect(stored.items).toHaveLength(0);
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await unlock(page, recovery!, true);
});

test('an uncertain vault creation retains 429 guidance until an explicit later retry', async ({
  page,
}) => {
  await setFixtureUser(page, crypto.randomUUID());
  await page.goto('/');
  await page.getByLabel('Master password', { exact: true }).fill(password);
  await page.getByLabel('Confirm master password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Set up your vault' }).click();
  const recovery = await page.locator('.recovery-secret').textContent();
  await page.getByLabel('I saved my recovery key securely.').check();
  const attempts: string[] = [];
  let saturated = false;
  await page.route(metadataUrl, async (route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      attempts.push(request.postData() ?? '');
      if (attempts.length === 1) return route.abort('failed');
      if (!saturated) return route.continue();
    } else if (request.method() !== 'GET' || !saturated) {
      return route.continue();
    }
    await route.fulfill({
      status: 429,
      headers: { 'Retry-After': '170' },
      json: { error: 'limited' },
    });
  });
  await page.getByRole('button', { name: 'Create my vault' }).click();
  await expect(page.getByRole('button', { name: 'Retry vault creation' })).toBeVisible({
    timeout: networkTimeout,
  });
  saturated = true;
  await page.getByRole('button', { name: 'Retry vault creation' }).click();
  await expect(page.getByRole('status')).toContainText('original vault creation may still commit');
  await expect(page.getByRole('status')).toContainText('Wait 170 seconds');
  await page.getByRole('button', { name: 'Check creation status' }).click();
  await expect(page.getByRole('status')).toContainText('creation is uncertain');
  await expect(page.getByRole('status')).toContainText('Wait 170 seconds');
  await page.waitForTimeout(100);
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toBe(attempts[0]);
  await expect(page.locator('.recovery-secret')).toHaveText(recovery!);
  saturated = false;
  await page.getByRole('button', { name: 'Check creation status' }).click();
  await expect(page.getByRole('button', { name: 'Retry vault creation' })).toBeVisible();
  await page.getByRole('button', { name: 'Retry vault creation' }).click();
  await expect(page.getByRole('heading', { name: 'Your vault', exact: true })).toBeVisible();
  expect(attempts).toHaveLength(3);
  expect(attempts[2]).toBe(attempts[0]);
});

test('retrying an uncommitted import reuses its exact item id and encrypted payload', async ({
  page,
}) => {
  await setup(page);
  await addNamedEntry(page, 'Import retry entry', 'Backup content');
  const before = await storedVault(page);
  await page.getByRole('button', { name: 'Vault settings' }).click();
  const downloadPromise = page.waitForEvent('download', { timeout: networkTimeout });
  await page.getByRole('button', { name: 'Download encrypted backup' }).click();
  const backup = await (await downloadPromise).path();
  expect(backup).toBeTruthy();
  await page.getByLabel('Encrypted backup file').setInputFiles(backup!);
  await page.getByLabel('Backup master password or recovery key').fill(password);
  const attempts = await loseFirstWrite(page, itemWriteUrl);

  await page.getByRole('button', { name: 'Validate and import' }).click();
  await expect(page.getByRole('button', { name: 'Retry import', exact: true })).toBeEnabled({
    timeout: networkTimeout,
  });
  expect(attempts).toHaveLength(1);
  expect(await storedVault(page)).toEqual(before);
  await page.getByRole('button', { name: 'Retry import', exact: true }).click();
  await expect
    .poll(async () => (await storedVault(page)).items.length, {
      timeout: networkTimeout,
    })
    .toBe(2);
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(attempts[0].path).not.toBe(`/api/vault/items/${before.items[0].id}`);
  const body = JSON.parse(attempts[0].body!) as {
    vaultId: string;
    expectedVersion: number;
    expectedWrappingVersion: number;
    data: { algorithm: string; ciphertext: string };
  };
  expect(body.vaultId).toBe(before.metadata.id);
  expect(body.expectedVersion).toBe(0);
  expect(body.expectedWrappingVersion).toBe(before.metadata.wrappingVersion);
  expect(body.data.algorithm).toBe('AES-256-GCM');
  expect(body.data.ciphertext).toEqual(expect.any(String));
  expect((await storedVault(page)).items.map((item) => item.version)).toEqual([1, 1]);
});

test('an uncertain import retains retry guidance through continued 429s and explicit sync', async ({
  page,
}) => {
  await setup(page);
  await addNamedEntry(page, 'Rate-limited import', 'Backup content');
  await page.getByRole('button', { name: 'Vault settings' }).click();
  const download = page.waitForEvent('download', { timeout: networkTimeout });
  await page.getByRole('button', { name: 'Download encrypted backup' }).click();
  const backup = await (await download).path();
  expect(backup).toBeTruthy();
  await page.getByLabel('Encrypted backup file').setInputFiles(backup!);
  await page.getByLabel('Backup master password or recovery key').fill(password);
  const gate = requestGate();
  const attempts: string[] = [];
  let saturated = false;
  let original: Promise<void> | undefined;
  let originalStatus = 0;
  let originalError: unknown;
  await page.route(metadataUrl, async (route) => {
    if (saturated && route.request().method() === 'GET')
      return route.fulfill({
        status: 429,
        headers: { 'Retry-After': '170' },
        json: { error: 'limited' },
      });
    await route.continue();
  });
  await page.route(itemWriteUrl, async (route) => {
    const request = route.request();
    if (request.method() !== 'PUT') return route.continue();
    const body = request.postData() ?? '';
    attempts.push(body);
    if (attempts.length === 1) {
      const headers = {
        'content-type': 'application/json',
        origin: new URL(request.url()).origin,
        [SESSION_HEADER]: request.headers()[SESSION_HEADER.toLowerCase()],
      };
      original = (async () => {
        await gate.hold();
        const response = await page.request.put(request.url(), {
          headers,
          data: body,
          timeout: networkTimeout,
        });
        originalStatus = response.status();
        await response.dispose();
      })().catch((error: unknown) => {
        originalError = error;
      });
      return route.abort('failed');
    }
    saturated = true;
    await route.fulfill({
      status: 429,
      headers: { 'Retry-After': '170' },
      json: { error: 'limited' },
    });
  });
  try {
    await page.getByRole('button', { name: 'Validate and import' }).click();
    await expect(page.getByRole('button', { name: 'Retry import' })).toBeVisible({
      timeout: networkTimeout,
    });
    await page.getByRole('button', { name: 'Retry import' }).click();
    await expect(page.getByRole('alert')).toContainText('original import entry may still commit');
    await expect(page.getByRole('alert')).toContainText('Wait 170 seconds');
    await page.getByRole('button', { name: 'Check import status' }).click();
    await expect(page.getByRole('alert')).toContainText('may have committed');
    await expect(page.getByRole('alert')).toContainText('Wait 170 seconds');
    await expect(page.getByRole('button', { name: 'Retry import' })).toBeVisible();
    await page.waitForTimeout(100);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
    gate.release();
    await original;
    expect(originalError).toBeUndefined();
    expect(originalStatus).toBe(200);
    saturated = false;
    await page.getByRole('button', { name: 'Sync', exact: false }).click();
    await expect(page.getByRole('alert')).toContainText('1 confirmed entries');
    await expect(page.getByRole('button', { name: 'Retry import' })).toHaveCount(0);
    expect(attempts).toHaveLength(2);
  } finally {
    gate.release();
  }
});

for (const firstStatus of [409, 429]) {
  test(`a partial import preserves rejection context and the latest refresh 429 after ${firstStatus}`, async ({
    page,
  }) => {
    await setup(page);
    await addNamedEntry(page, 'Partial import first', 'First backup entry');
    await addNamedEntry(page, 'Partial import second', 'Second backup entry');
    const before = await storedVault(page);
    await page.getByRole('button', { name: 'Vault settings' }).click();
    const download = page.waitForEvent('download', { timeout: networkTimeout });
    await page.getByRole('button', { name: 'Download encrypted backup' }).click();
    const backup = await (await download).path();
    expect(backup).toBeTruthy();
    await page.getByLabel('Encrypted backup file').setInputFiles(backup!);
    await page.getByLabel('Backup master password or recovery key').fill(password);
    let writes = 0;
    let refreshDenials = 0;
    await page.route(metadataUrl, async (route) => {
      if (writes >= 2 && route.request().method() === 'GET') {
        refreshDenials++;
        return route.fulfill({
          status: 429,
          headers: { 'Retry-After': '170' },
          json: { error: 'limited' },
        });
      }
      await route.continue();
    });
    await page.route(itemWriteUrl, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      writes++;
      if (writes === 1) return route.continue();
      await route.fulfill({
        status: firstStatus,
        headers: firstStatus === 429 ? { 'Retry-After': '40' } : {},
        json: { error: 'rejected' },
      });
    });
    await page.getByRole('button', { name: 'Validate and import' }).click();
    await expect(page.getByRole('alert')).toContainText('1 confirmed entries');
    await expect(page.getByRole('alert')).toContainText('last request was rejected');
    await expect(page.getByRole('alert')).toContainText('Wait 170 seconds');
    await expect(page.getByRole('alert')).not.toContainText('Wait 40 seconds');
    await page.waitForTimeout(100);
    expect(writes).toBe(2);
    expect(refreshDenials).toBe(1);
    expect((await storedVault(page)).items).toHaveLength(before.items.length + 1);
  });
}

for (const outcome of ['before delivery', 'after commit'] as const) {
  test(`an import receipt survives a wrapper change when the response is lost ${outcome}`, async ({
    page,
  }) => {
    const replacement = 'new import wrapper password';
    const alternate =
      outcome === 'after commit' ? await provisionOtherAccount(page, 'empty') : null;
    const owner = crypto.randomUUID();
    await setup(page, owner);
    await addNamedEntry(page, 'Import wrapper entry', 'Backup content');
    const before = await storedVault(page);
    await page.getByRole('button', { name: 'Vault settings' }).click();
    const download = page.waitForEvent('download', { timeout: networkTimeout });
    await page.getByRole('button', { name: 'Download encrypted backup' }).click();
    const backup = await (await download).path();
    expect(backup).toBeTruthy();
    await page.getByLabel('Encrypted backup file').setInputFiles(backup!);
    await page.getByLabel('Backup master password or recovery key').fill(password);
    const gate = requestGate();
    let requests = 0;
    let committedStatus = 0;
    let submitted: string | null = null;
    let firstRead = true;
    await page.route(metadataUrl, async (route) => {
      if (
        outcome !== 'after commit' ||
        !requests ||
        !firstRead ||
        route.request().method() !== 'GET'
      )
        return route.continue();
      firstRead = false;
      const response = await route.fetch({ timeout: networkTimeout });
      await gate.hold();
      await route.fulfill({ response }).catch(() => {});
    });
    await page.route(itemWriteUrl, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      requests++;
      submitted = route.request().postData();
      if (requests !== 1) return route.continue();
      if (outcome === 'after commit') {
        const response = await route.fetch({ timeout: networkTimeout });
        committedStatus = response.status();
      }
      await route.abort('failed');
    });
    let other: Page | undefined;
    try {
      await page.getByRole('button', { name: 'Validate and import' }).click();
      if (outcome === 'after commit') {
        await gate.waitForRequest();
        expect(committedStatus).toBe(200);
        await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
        gate.release();
      } else {
        await expect(page.getByRole('button', { name: 'Retry import' })).toBeVisible({
          timeout: networkTimeout,
        });
      }
      other = await page.context().newPage();
      await other.goto('/');
      await unlock(other);
      await other.getByRole('button', { name: 'Vault settings' }).click();
      await other
        .getByLabel('Current master password or recovery key', { exact: true })
        .first()
        .fill(password);
      await other.getByLabel('New master password', { exact: true }).fill(replacement);
      await other.getByLabel('Confirm new master password', { exact: true }).fill(replacement);
      await other.getByRole('button', { name: 'Change master password', exact: true }).click();
      await expect(other.getByRole('status')).toContainText('master password was changed');
      await other.close();
      other = undefined;
      await page.bringToFront();
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);

      if (alternate) {
        await setFixtureUser(page, alternate.user);
        await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
        await page.getByRole('button', { name: 'Unlock vault' }).click();
        await expect(page.getByRole('status')).toContainText(/session or vault changed/i);
        await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
        await unlock(page);
        await expect(page.getByRole('button', { name: 'Check import status' })).toHaveCount(0);
        await expect(page.getByRole('alert')).toHaveCount(0);
        await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
        await setFixtureUser(page, owner);
        await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
        await page.getByRole('button', { name: 'Unlock vault' }).click();
        await expect(page.getByRole('status')).toContainText(/session or vault changed/i);
        await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
      }
      await unlock(page, replacement);
      await expect(page.getByRole('alert')).toContainText(/import.*(?:may|committed)/i);
      await page.getByRole('button', { name: 'Check import status' }).click();
      if (outcome === 'after commit') {
        await expect(page.getByRole('alert')).toContainText('1 confirmed entries');
      } else {
        await expect(page.getByRole('alert')).toContainText('last entry was not imported');
      }
      await expect(page.getByRole('button', { name: 'Retry import' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Check import status' })).toHaveCount(0);
      const after = await storedVault(page);
      expect(after.items).toHaveLength(before.items.length + (outcome === 'after commit' ? 1 : 0));
      if (outcome === 'after commit') {
        expect(submitted).toBeTruthy();
        const body = JSON.parse(submitted!) as { data: unknown };
        expect(
          after.items.some((item) => JSON.stringify(item.data) === JSON.stringify(body.data)),
        ).toBe(true);
      }
      expect(requests).toBe(1);
    } finally {
      gate.release();
      if (other) await other.close();
    }
  });
}

test('credential outcome notices are hidden until the original vault is revalidated', async ({
  page,
}) => {
  const alternate = await provisionOtherAccount(page, 'empty');
  const owner = crypto.randomUUID();
  await setup(page, owner);
  await page.getByRole('button', { name: 'Vault settings' }).click();
  await page
    .getByLabel('Current master password or recovery key', { exact: true })
    .first()
    .fill(password);
  await page.getByLabel('New master password', { exact: true }).fill('unknown credential change');
  await page
    .getByLabel('Confirm new master password', { exact: true })
    .fill('unknown credential change');
  await page.route(wrappingUrl, (route) =>
    route.request().method() === 'PUT' ? route.abort('failed') : route.continue(),
  );
  await page.getByRole('button', { name: 'Change master password', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry credential change' })).toBeEnabled({
    timeout: networkTimeout,
  });
  await expect(page.getByRole('alert')).toContainText(/unconfirmed|may have committed/i);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('alert')).toContainText(/unconfirmed|may have committed/i);
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);

  await setFixtureUser(page, alternate.user);
  await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Unlock vault' }).click();
  await expect(page.getByRole('status')).toContainText(/session or vault changed/i);
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await unlock(page);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();

  await setFixtureUser(page, owner);
  await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Unlock vault' }).click();
  await expect(page.getByRole('status')).toContainText(/session or vault changed/i);
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await unlock(page);
  await expect(page.getByRole('button', { name: 'Check credential change' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText(/credential change may have committed/i);
});

test('a successful credential change warns if a later rotation supersedes it before refresh', async ({
  page,
  context,
}) => {
  const firstReplacement = 'first superseded browser password';
  const latestPassword = 'latest browser rotation password';
  await setup(page);
  await addNamedEntry(page, 'Superseded rotation entry', 'Survives both changes');
  const before = await storedVault(page);
  const other = await context.newPage();
  await other.bringToFront();
  await other.goto('/');
  await unlock(other);
  await page.bringToFront();
  await page.getByRole('button', { name: 'Vault settings' }).click();
  await page
    .getByLabel('Current master password or recovery key', { exact: true })
    .first()
    .fill(password);
  await page.getByLabel('New master password', { exact: true }).fill(firstReplacement);
  await page.getByLabel('Confirm new master password', { exact: true }).fill(firstReplacement);

  const gate = requestGate();
  let firstWrite = true;
  let firstStatus = 0;
  await page.route(wrappingUrl, async (route) => {
    if (route.request().method() !== 'PUT' || !firstWrite) return route.continue();
    firstWrite = false;
    const response = await route.fetch({ timeout: networkTimeout });
    firstStatus = response.status();
    await gate.hold();
    await route.fulfill({ response });
  });
  try {
    await page.getByRole('button', { name: 'Change master password', exact: true }).click();
    await gate.waitForRequest();
    expect(firstStatus).toBe(200);
    expect((await storedVault(page)).metadata.wrappingVersion).toBe(
      before.metadata.wrappingVersion + 1,
    );

    await other.bringToFront();
    await other.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(other.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await unlock(other, firstReplacement);
    await other.getByRole('button', { name: 'Vault settings' }).click();
    await other
      .getByLabel('Current master password or recovery key', { exact: true })
      .first()
      .fill(firstReplacement);
    await other.getByLabel('New master password', { exact: true }).fill(latestPassword);
    await other.getByLabel('Confirm new master password', { exact: true }).fill(latestPassword);
    await other.getByRole('button', { name: 'Change master password', exact: true }).click();
    await expect(other.getByRole('status')).toContainText(/master password (?:was )?changed/i);
    expect((await storedVault(page)).metadata.wrappingVersion).toBe(
      before.metadata.wrappingVersion + 2,
    );
    gate.release();
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible({
      timeout: networkTimeout,
    });
    await page.bringToFront();
  } finally {
    gate.release();
  }

  await expect(page.getByRole('alert')).toHaveCount(0);
  const after = await storedVault(page);
  expect(after.metadata.wrappingVersion).toBe(before.metadata.wrappingVersion + 2);
  expect(after.items).toEqual(before.items);
  await page.getByLabel('Master password or recovery key', { exact: true }).fill(firstReplacement);
  await page.getByRole('button', { name: 'Unlock vault' }).click();
  await expect(page.getByRole('status')).toContainText('Cryptographic operation failed');
  await unlock(page, latestPassword);
  await expect(page.getByRole('alert')).toContainText(
    /later|newer|another|supersed|changed again/i,
  );
  let recoveryWrites = 0;
  page.on('request', (request) => {
    if (wrappingUrl(new URL(request.url())) && request.method() === 'PUT') recoveryWrites++;
  });
  await page.getByRole('button', { name: 'Check credential change' }).click();
  await expect(page.getByRole('alert')).toContainText(/superseded/i);
  await expect(page.getByRole('button', { name: 'Check credential change' })).toHaveCount(0);
  expect(recoveryWrites).toBe(0);
  expect(await storedVault(page)).toEqual(after);
  await expect(page.locator('.entry-row').first()).toContainText('Superseded rotation entry');
});

for (const event of ['blur', 'hidden'] as const) {
  test(`${event} masks the vault until the pinned session is revalidated`, async ({ page }) => {
    const other = await provisionOtherAccount(page, 'populated');
    await page.bringToFront();
    await setup(page);
    await addNamedEntry(page, 'Foreground account entry', 'Previously saved notes');
    await page.getByLabel('Notes', { exact: true }).fill('Private unsaved foreground draft');

    async function conceal() {
      await page.evaluate((kind) => {
        if (kind === 'blur') {
          window.dispatchEvent(new Event('blur'));
        } else {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'hidden',
          });
          document.dispatchEvent(new Event('visibilitychange'));
        }
      }, event);
    }
    async function returnToPage() {
      await page.evaluate((kind) => {
        if (kind === 'blur') {
          window.dispatchEvent(new Event('focus'));
        } else {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'visible',
          });
          document.dispatchEvent(new Event('visibilitychange'));
        }
      }, event);
    }

    await conceal();
    await expect(page.locator('.entry-row').first()).toBeHidden();
    await expect(page.getByLabel('Notes', { exact: true })).toBeHidden();
    const gate = requestGate();
    let delivered = false;
    await page.route(metadataUrl, async (route) => {
      const response = await route.fetch({ timeout: networkTimeout });
      await gate.hold();
      await route.fulfill({ response });
      delivered = true;
    });
    try {
      await returnToPage();
      await gate.waitForRequest();
      await expect(page.locator('.entry-row').first()).toBeHidden();
      await expect(page.getByLabel('Notes', { exact: true })).toBeHidden();
    } finally {
      gate.release();
    }
    await expect.poll(() => delivered, { timeout: networkTimeout }).toBe(true);
    await expect(page.getByLabel('Notes', { exact: true })).toHaveValue(
      'Private unsaved foreground draft',
    );
    await expect(page.locator('.entry-row').first()).toContainText('Foreground account entry');
    await page.unroute(metadataUrl);

    await conceal();
    await expect(page.getByLabel('Notes', { exact: true })).toBeHidden();
    await setFixtureUser(page, other.user);
    await returnToPage();
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await expect(page.getByRole('status')).toContainText(/session|vault.*changed/i);
    await expect(page.getByLabel('Notes', { exact: true })).toHaveCount(0);
    await expect(page.locator('.entry-row')).toHaveCount(0);
    expect(await storedVault(page)).toEqual(other.vault);
    await unlock(page);
    await expect(page.locator('.entry-row').first()).toContainText('Other account entry');
  });
}

test('a stale setup gate cannot initialize the newly authenticated account', async ({ page }) => {
  const other = await provisionOtherAccount(page, 'populated');
  await page.bringToFront();
  await setFixtureUser(page, crypto.randomUUID()); // This account has no vault.
  const gate = requestGate();
  let firstMetadata = true;
  let capturedStatus = 0;
  let capturedMetadata: unknown = 'not received';
  let delivered = false;
  let writes = 0;
  page.on('request', (request) => {
    if (metadataUrl(new URL(request.url())) && request.method() === 'POST') writes++;
  });
  await page.route(metadataUrl, async (route) => {
    if (route.request().method() !== 'GET' || !firstMetadata) return route.continue();
    firstMetadata = false;
    const response = await route.fetch({ timeout: networkTimeout });
    capturedStatus = response.status();
    capturedMetadata = await response.json();
    await gate.hold();
    await route.fulfill({ response });
    delivered = true;
  });
  try {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await gate.waitForRequest();
    expect(capturedStatus).toBe(200);
    expect(capturedMetadata).toBeNull();
    await setFixtureUser(page, other.user);
  } finally {
    gate.release();
  }
  await expect.poll(() => delivered, { timeout: networkTimeout }).toBe(true);
  // This form came from the old account's response; it must not bootstrap B.
  await page.getByLabel('Master password', { exact: true }).fill('old gate setup password');
  await page.getByLabel('Confirm master password', { exact: true }).fill('old gate setup password');
  await page.getByRole('button', { name: 'Set up your vault' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText(/session|vault.*changed/i);
  await expect(page.locator('.recovery-secret')).toHaveCount(0);
  await expect(page.locator('.entry-row')).toHaveCount(0);
  expect(writes).toBe(0);
  expect(await storedVault(page)).toEqual(other.vault);

  // B can only be opened by a separate submission after its own gate reloads.
  await unlock(page);
  await expect(page.locator('.entry-row').first()).toContainText('Other account entry');
});

test('a stale unlock gate cannot unlock the newly authenticated account', async ({ page }) => {
  const other = await provisionOtherAccount(page, 'populated');
  await page.bringToFront();
  await setup(page);
  await addNamedEntry(page, 'Old gate entry', 'Old account secret');
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await setFixtureUser(page, other.user);

  await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Unlock vault' }).click();
  await expect(page.getByRole('status')).toContainText(/session|vault.*changed/i);
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await expect(page.locator('.entry-row')).toHaveCount(0);
  expect(await storedVault(page)).toEqual(other.vault);
  await unlock(page);
  await expect(page.locator('.entry-row').first()).toContainText('Other account entry');
});

test('proof-regression: credential reconciliation locks before decrypting an accepted stale bundle', async ({
  page,
}) => {
  await setup(page);
  const before = await storedVault(page);
  await page.getByRole('button', { name: 'Vault settings' }).click();
  await page
    .getByLabel('Current master password or recovery key', { exact: true })
    .first()
    .fill(password);
  await page.getByLabel('New master password', { exact: true }).fill('proof replacement password');
  await page
    .getByLabel('Confirm new master password', { exact: true })
    .fill('proof replacement password');
  const gate = requestGate();
  let writeStatus = 0;
  await page.route(wrappingUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    await gate.hold();
    const response = await route.fetch({ timeout: networkTimeout });
    writeStatus = response.status();
    await route.fulfill({ response });
  });
  try {
    await page.getByRole('button', { name: 'Change master password', exact: true }).click();
    await gate.waitForRequest();
    await page.evaluate(() => {
      const tracked = window as unknown as { proofCredentialDecrypts: number };
      tracked.proofCredentialDecrypts = 0;
      const original = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (this: Worker, message: unknown, ...args: unknown[]) {
        if (message && typeof message === 'object' && 'request' in message) {
          const request = message.request;
          if (request && typeof request === 'object' && 'op' in request && request.op === 'decrypt')
            tracked.proofCredentialDecrypts++;
        }
        return Reflect.apply(original, this, [message, ...args]);
      } as typeof Worker.prototype.postMessage;
    });
    const changed = await page.request.put('/api/vault/wrappings', {
      headers: await proofSessionHeaders(page),
      data: {
        vaultId: before.metadata.id,
        expectedVersion: before.metadata.wrappingVersion,
        bundle: before.metadata.bundle,
      },
      timeout: networkTimeout,
    });
    expect(changed.status()).toBe(200);
    const advanced = await storedVault(page);
    expect(advanced.metadata.wrappingVersion).toBe(before.metadata.wrappingVersion + 1);
    expect(advanced.metadata.bundle).toEqual(before.metadata.bundle);
    gate.release();
    await expect.poll(() => writeStatus, { timeout: networkTimeout }).toBe(409);
    await expect
      .poll(
        async () => {
          if (await page.getByRole('heading', { name: 'Welcome back' }).count()) return 'locked';
          const alerts = await page.getByRole('alert').allTextContents();
          return alerts.some((text) => /still unconfirmed/i.test(text)) ? 'unconfirmed' : 'pending';
        },
        { timeout: networkTimeout },
      )
      .not.toBe('pending');
    const decrypts = await page.evaluate(() => {
      const tracked = window as unknown as { proofCredentialDecrypts: number };
      return tracked.proofCredentialDecrypts;
    });
    expect(decrypts, 'incompatible wrapping metadata must be fenced before decrypt').toBe(0);
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await unlock(page);
    await expect(page.getByRole('alert')).toContainText(
      /unconfirmed|not.*(?:saved|applied)|may have committed|credential.*changed/i,
    );
  } finally {
    gate.release();
  }
});

test('foreground validation fences a newer same-bundle wrapping before decrypt', async ({
  page,
}) => {
  await setup(page);
  const before = await storedVault(page);
  await page.evaluate(() => {
    const tracked = window as unknown as { foregroundDecrypts: number };
    tracked.foregroundDecrypts = 0;
    const original = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: unknown, ...args: unknown[]) {
      if (message && typeof message === 'object' && 'request' in message) {
        const request = message.request;
        if (request && typeof request === 'object' && 'op' in request && request.op === 'decrypt')
          tracked.foregroundDecrypts++;
      }
      return Reflect.apply(original, this, [message, ...args]);
    } as typeof Worker.prototype.postMessage;
  });
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  const changed = await page.request.put('/api/vault/wrappings', {
    headers: await proofSessionHeaders(page),
    data: {
      vaultId: before.metadata.id,
      expectedVersion: before.metadata.wrappingVersion,
      bundle: before.metadata.bundle,
    },
    timeout: networkTimeout,
  });
  expect(changed.status()).toBe(200);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as unknown as { foregroundDecrypts: number }).foregroundDecrypts,
    ),
  ).toBe(0);
  await expect(page.getByRole('status')).toContainText('Vault credentials changed');
  await unlock(page);
});

for (const kind of ['item', 'import'] as const) {
  test(`proof-regression: ${kind} receipt survives an unknown commit followed by a tombstone`, async ({
    page,
  }) => {
    await setup(page);
    if (kind === 'item') {
      await page.getByRole('button', { name: 'New entry' }).click();
      await page.getByLabel('Entry name', { exact: true }).fill('Proof uncertain item');
      await page.getByLabel('Notes', { exact: true }).fill('Proof private item note');
    } else {
      await addNamedEntry(page, 'Proof import source', 'Proof private import note');
      await proofPrepareImport(page);
    }
    const gate = requestGate();
    let held = false;
    let writes = 0;
    let originalStatus = 0;
    const captured: {
      attempted?: {
        id: string;
        vaultId: string;
        expectedVersion: number;
        expectedWrappingVersion: number;
        data: unknown;
      };
    } = {};
    await page.route(metadataUrl, async (route) => {
      if (route.request().method() === 'GET' && originalStatus === 200 && !held) {
        held = true;
        await gate.hold();
      }
      await route.continue().catch(() => {});
    });
    await page.route(itemWriteUrl, async (route) => {
      const request = route.request();
      if (request.method() !== 'PUT') return route.continue();
      writes++;
      const body = JSON.parse(request.postData() ?? '{}') as {
        vaultId: string;
        expectedVersion: number;
        expectedWrappingVersion: number;
        data: unknown;
      };
      captured.attempted = { ...body, id: new URL(request.url()).pathname.split('/').at(-1)! };
      const response = await route.fetch({ timeout: networkTimeout });
      originalStatus = response.status();
      await route.abort('failed');
    });
    try {
      await page
        .getByRole('button', {
          name: kind === 'item' ? 'Save entry' : 'Validate and import',
          exact: true,
        })
        .click();
      await gate.waitForRequest();
      expect(originalStatus).toBe(200);
      const sent = captured.attempted!;
      expect(sent).toBeDefined();
      expect(sent.expectedVersion).toBe(0);
      const committed = (await storedVault(page)).items.find((item) => item.id === sent.id);
      expect(committed).toEqual({ id: sent.id, version: 1, data: sent.data });
      const tombstone = await page.request.put(`/api/vault/items/${sent.id}`, {
        headers: await proofSessionHeaders(page),
        data: {
          vaultId: sent.vaultId,
          expectedVersion: 1,
          expectedWrappingVersion: sent.expectedWrappingVersion,
          data: null,
        },
        timeout: networkTimeout,
      });
      expect(tombstone.status()).toBe(200);
      expect((await storedVault(page)).items.find((item) => item.id === sent.id)).toEqual({
        id: sent.id,
        version: 2,
        data: null,
      });
      gate.release();
      const checkName = kind === 'item' ? 'Check save status' : 'Check import status';
      const retryName = kind === 'item' ? 'Retry save' : 'Retry import';
      const warning = kind === 'item' ? page.getByRole('status') : page.getByRole('alert');
      await expect(warning).toContainText(
        /unconfirmed|uncertain|not confirmed|cannot be confirmed|could not be confirmed|may have committed/i,
      );
      await expect(page.getByRole('button', { name: checkName })).toBeEnabled({
        timeout: networkTimeout,
      });
      await expect(page.getByRole('button', { name: retryName })).toHaveCount(0);
      await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
      await expect(page.locator('body')).not.toContainText(
        kind === 'item' ? 'Proof private item note' : 'Proof private import note',
      );
      await unlock(page);
      await expect(page.getByRole('button', { name: checkName })).toBeEnabled();
      await page.getByRole('button', { name: checkName }).click();
      await expect(warning).toContainText(
        /unconfirmed|uncertain|not confirmed|cannot be confirmed|could not be confirmed|may have committed/i,
      );
      await expect(page.getByRole('button', { name: checkName })).toBeEnabled();
      expect(writes).toBe(1);
      expect((await storedVault(page)).items.find((item) => item.id === sent.id)).toEqual({
        id: sent.id,
        version: 2,
        data: null,
      });
    } finally {
      gate.release();
    }
  });
}

for (const kind of ['import', 'credential'] as const) {
  test(`proof-regression: ${kind} outcome is hidden during revalidation and from another account`, async ({
    page,
  }) => {
    const alternate = await provisionOtherAccount(page, 'empty');
    const owner = crypto.randomUUID();
    const replacement = 'proof outcome replacement password';
    await setup(page, owner);
    let outcome: string;
    if (kind === 'import') {
      await addNamedEntry(page, 'Proof outcome entry', 'Proof outcome secret');
      await proofPrepareImport(page);
      await page.getByRole('button', { name: 'Validate and import' }).click();
      outcome = 'Imported 1 entries.';
    } else {
      await page.getByRole('button', { name: 'Vault settings' }).click();
      await page
        .getByLabel('Current master password or recovery key', { exact: true })
        .first()
        .fill(password);
      await page.getByLabel('New master password', { exact: true }).fill(replacement);
      await page.getByLabel('Confirm new master password', { exact: true }).fill(replacement);
      await page.getByRole('button', { name: 'Change master password', exact: true }).click();
      outcome = 'The master password was changed.';
    }
    await expect(page.getByRole('status')).toContainText(outcome);
    await expect(page.getByRole('button', { name: 'Sync', exact: false })).toBeEnabled();
    const gate = requestGate();
    let held = false;
    await page.route(metadataUrl, async (route) => {
      if (route.request().method() === 'GET' && !held) {
        held = true;
        await gate.hold();
      }
      await route.continue().catch(() => {});
    });
    try {
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      await setFixtureUser(page, alternate.user);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await gate.waitForRequest();
      await expect(page.getByText('Checking the authenticated vault session…')).toBeVisible();
      await expect(page.getByRole('status')).not.toContainText(outcome);
      expect((await page.getByRole('alert').allTextContents()).join(' ')).not.toContain(outcome);
    } finally {
      gate.release();
    }
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await unlock(page);
    await expect(page.getByRole('status')).not.toContainText(outcome);
    expect((await page.getByRole('alert').allTextContents()).join(' ')).not.toContain(outcome);
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await setFixtureUser(page, owner);
    await page.getByLabel('Master password or recovery key', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Unlock vault' }).click();
    await expect(page.getByRole('status')).toContainText(/session|vault.*changed/i);
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await unlock(page, kind === 'credential' ? replacement : password);
  });
}

test('proof-regression: partial import warning tracks a newer sync retry interval', async ({
  page,
}) => {
  await setup(page);
  await addNamedEntry(page, 'Proof partial first', 'Proof backup one');
  await addNamedEntry(page, 'Proof partial second', 'Proof backup two');
  const before = await storedVault(page);
  await proofPrepareImport(page);
  let writes = 0;
  let firstStatus = 0;
  let refreshDenials = 0;
  await page.route(metadataUrl, async (route) => {
    if (route.request().method() === 'GET' && writes >= 2) {
      refreshDenials++;
      return route.fulfill({
        status: 429,
        headers: { 'Retry-After': refreshDenials === 1 ? '40' : '170' },
        json: { error: 'limited' },
      });
    }
    await route.continue();
  });
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    writes++;
    if (writes === 1) {
      const response = await route.fetch({ timeout: networkTimeout });
      firstStatus = response.status();
      return route.fulfill({ response });
    }
    await route.fulfill({ status: 409, json: { error: 'conflict' } });
  });
  await page.getByRole('button', { name: 'Validate and import' }).click();
  const warning = page.getByRole('alert');
  await expect(warning).toContainText('1 confirmed entries');
  await expect(warning).toContainText('last request was rejected');
  await expect(warning).toContainText('Wait 40 seconds');
  expect(firstStatus).toBe(200);
  expect(writes).toBe(2);
  expect(refreshDenials).toBe(1);
  expect((await storedVault(page)).items).toHaveLength(before.items.length + 1);

  await page.getByRole('button', { name: 'Sync', exact: false }).click();
  await expect(page.getByRole('status')).toContainText('Wait 170 seconds');
  await expect(warning).toContainText('1 confirmed entries');
  await expect(warning).toContainText('last request was rejected');
  await expect(warning).toContainText('Wait 170 seconds');
  await expect(warning).not.toContainText('Wait 40 seconds');
  await page.waitForTimeout(100);
  expect(refreshDenials).toBe(2);
  expect(writes).toBe(2);
});

test('proof-regression: a committed final import retains its count through repeated 429 checks', async ({
  page,
}) => {
  await setup(page);
  await addNamedEntry(page, 'Proof confirmed first', 'Proof confirmed one');
  await addNamedEntry(page, 'Proof confirmed second', 'Proof confirmed two');
  const before = await storedVault(page);
  await proofPrepareImport(page);
  let writes = 0;
  const statuses: number[] = [];
  let saturated = true;
  let refreshDenials = 0;
  await page.route(metadataUrl, async (route) => {
    if (saturated && route.request().method() === 'GET' && writes >= 2) {
      refreshDenials++;
      return route.fulfill({
        status: 429,
        headers: { 'Retry-After': refreshDenials === 1 ? '40' : '170' },
        json: { error: 'limited' },
      });
    }
    await route.continue();
  });
  await page.route(itemWriteUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    writes++;
    const response = await route.fetch({ timeout: networkTimeout });
    statuses.push(response.status());
    await route.fulfill({ response });
  });
  await page.getByRole('button', { name: 'Validate and import' }).click();
  const warning = page.getByRole('alert');
  await expect(warning).toContainText('2 confirmed entries');
  await expect(warning).toContainText('Wait 40 seconds');
  await expect(page.getByRole('button', { name: 'Check import status' })).toBeEnabled();
  expect(statuses).toEqual([200, 200]);
  expect((await storedVault(page)).items).toHaveLength(before.items.length + 2);

  await page.getByRole('button', { name: 'Check import status' }).click();
  await expect(warning).toContainText('Wait 170 seconds');
  await expect(warning).toContainText('2 confirmed entries');
  await expect(warning).not.toContainText('1 confirmed entries');
  await expect(warning).not.toContainText('last entry may have committed');
  await expect(page.getByRole('button', { name: 'Check import status' })).toBeEnabled();
  expect(refreshDenials).toBe(2);
  expect(writes).toBe(2);

  saturated = false;
  await page.getByRole('button', { name: 'Sync', exact: false }).click();
  await expect(warning).toContainText('2 confirmed entries');
  await expect(warning).toContainText('repeated imports create duplicates');
  await expect(page.getByRole('button', { name: 'Check import status' })).toHaveCount(0);
  expect(writes).toBe(2);
});

for (const [format, invalid] of [
  ['IMF-fixdate', 'Fri, 31 Feb 2023 08:49:37 GMT'],
  ['RFC 850', 'Friday, 31-Feb-23 08:49:37 GMT'],
  ['asctime', 'Fri Feb 31 08:49:37 2023'],
] as const) {
  test(`proof-regression: invalid calendar ${format} Retry-After is not presented as a date`, async ({
    page,
  }) => {
    await setup(page);
    await page.route(metadataUrl, (route) =>
      route.fulfill({
        status: 429,
        headers: { 'Retry-After': invalid },
        json: { error: 'limited' },
      }),
    );
    await page.getByRole('button', { name: 'Sync', exact: false }).click();
    await expect(page.getByRole('status')).toContainText('Wait before trying again');
    await expect(page.getByRole('status')).not.toContainText(invalid);
  });
}

test('proof-regression: large valid Retry-After retains exact or safe lower-bound timing', async ({
  page,
}) => {
  await setup(page);
  const requested = '999999999999999999999';
  await page.route(metadataUrl, (route) =>
    route.fulfill({
      status: 429,
      headers: { 'Retry-After': requested },
      json: { error: 'limited' },
    }),
  );
  await page.getByRole('button', { name: 'Sync', exact: false }).click();
  await expect(page.getByRole('status')).toContainText('Too many requests');
  const text = (await page.getByRole('status').textContent()) ?? '';
  const exact =
    text.includes(requested) &&
    /wait|retry|delay|interval/i.test(text) &&
    /seconds?|secs?/i.test(text) &&
    !/invalid|unsupported|cannot (?:parse|interpret)/i.test(text);
  const bound = text.match(
    /(?:at least|more than|greater than|no less than|a minimum of|>=|≥)\s*(\d+)\s+(?:seconds?|secs?)|\b(\d+)\s+(?:seconds?|secs?)\s+(?:or more|or longer|or greater)/i,
  );
  const lower = bound ? BigInt(bound[1] ?? bound[2]) : 0n;
  const decadeInSeconds = 10n * 365n * 24n * 60n * 60n;
  expect(
    exact || (lower >= decadeInSeconds && lower <= BigInt(requested)),
    `retry guidance must preserve the delta or state a meaningful safe lower bound: ${text}`,
  ).toBe(true);
});

test('lock-surviving creation and credential receipts contain no plaintext credentials', async () => {
  const source = await readFile(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  const creation = source.match(/type InitializationReceipt = \{([\s\S]*?)\n\};/);
  const wrapping = source.match(/type WrappingReceipt = \{([\s\S]*?)\n\};/);
  const attempt = source.match(/type WrappingAttempt = \{([\s\S]*?)\n\};/);
  expect(creation).not.toBeNull();
  expect(wrapping).not.toBeNull();
  expect(attempt).not.toBeNull();
  expect(creation![1]).toMatch(/\bid:\s*string/);
  expect(creation![1]).toMatch(/\bbundle:\s*Bundle/);
  expect(creation![1]).toMatch(/\boutcome:/);
  expect(creation![1]).not.toMatch(/secret|password|credential/i);
  expect(wrapping![1]).toMatch(/\bpending:\s*boolean/);
  expect(attempt![1]).not.toMatch(/\b(?:password|credential|secret)\??\s*:/i);
  expect(source).toContain("if (pendingSecret.current) pendingSecret.current.value = ''");
});

for (const outcome of ['committed', 'unknown'] as const) {
  test(`locked initialization retains its ${outcome} outcome and never creates a second candidate`, async ({
    page,
  }) => {
    await setFixtureUser(page, crypto.randomUUID());
    await page.goto('/');
    await page.getByLabel('Master password', { exact: true }).fill(password);
    await page.getByLabel('Confirm master password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Set up your vault' }).click();
    const recovery = await page.locator('.recovery-secret').textContent();
    expect(recovery).toBeTruthy();
    await page.getByLabel('I saved my recovery key securely.').check();

    const gate = requestGate();
    const bodies: (string | null)[] = [];
    await page.route(metadataUrl, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      bodies.push(route.request().postData());
      if (bodies.length !== 1) return route.continue();
      await gate.hold();
      if (outcome === 'unknown') return route.abort('failed');
      const response = await route.fetch({ timeout: networkTimeout });
      await route.fulfill({ response });
    });
    try {
      await page.getByRole('button', { name: 'Create my vault' }).click();
      await gate.waitForRequest();
      await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
      await expect(
        page.getByRole('heading', { name: 'Check previous vault creation' }),
      ).toBeVisible();
      await expect(page.locator('.recovery-secret')).toHaveCount(0);
      await expect(page.locator('body')).not.toContainText(recovery!);
      await page.getByRole('button', { name: 'Check creation status' }).click();
      await expect(page.getByRole('alert')).toContainText(/still in progress/i);
      await expect(page.getByRole('button', { name: 'Retry vault creation' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Set up your vault' })).toHaveCount(0);
      expect(bodies).toHaveLength(1);

      gate.release();
      await expect(
        page.getByText('The request has settled; check the current vault metadata.'),
      ).toBeVisible({ timeout: networkTimeout });
      await page.getByRole('button', { name: 'Check creation status' }).click();
      if (outcome === 'unknown') {
        await expect(page.getByRole('alert')).toContainText(/may still commit/i);
        await expect(page.getByRole('button', { name: 'Retry vault creation' })).toBeEnabled();
        expect(bodies).toHaveLength(1);
        await page.getByRole('button', { name: 'Retry vault creation' }).click();
        await expect(page.getByRole('alert')).toContainText(/same creation was acknowledged/i);
        expect(bodies).toHaveLength(2);
        expect(bodies[1]).toBe(bodies[0]);
        await page.getByRole('button', { name: 'Check creation status' }).click();
      }
      await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
      await expect(page.getByRole('alert')).toContainText(/previously saved recovery key/i);
      const candidate = JSON.parse(bodies[0]!) as { id: string; bundle: unknown };
      const stored = await storedVault(page);
      expect(stored.metadata.id).toBe(candidate.id);
      expect(stored.metadata.bundle).toEqual(candidate.bundle);
      await unlock(page, recovery!, true);
      expect(bodies).toHaveLength(outcome === 'unknown' ? 2 : 1);
    } finally {
      gate.release();
    }
  });
}

test('a pending creation receipt is visible only for its authenticated principal', async ({
  page,
}) => {
  const owner = crypto.randomUUID();
  const alternate = crypto.randomUUID();
  await setFixtureUser(page, owner);
  await page.goto('/');
  await page.getByLabel('Master password', { exact: true }).fill(password);
  await page.getByLabel('Confirm master password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Set up your vault' }).click();
  await page.getByLabel('I saved my recovery key securely.').check();
  const gate = requestGate();
  let writes = 0;
  await page.route(metadataUrl, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    writes++;
    await gate.hold();
    await route.abort('failed');
  });
  try {
    await page.getByRole('button', { name: 'Create my vault' }).click();
    await gate.waitForRequest();
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await setFixtureUser(page, alternate);
    await page.getByRole('button', { name: 'Check creation status' }).click();
    await expect(page.getByRole('heading', { name: 'Make yourself at home' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Check previous vault creation' })).toHaveCount(
      0,
    );
    await expect(page.getByText(/previously saved recovery key/i)).toHaveCount(0);

    await setFixtureUser(page, owner);
    await page.getByLabel('Master password', { exact: true }).fill(password);
    await page.getByLabel('Confirm master password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Set up your vault' }).click();
    await expect(
      page.getByRole('heading', { name: 'Check previous vault creation' }),
    ).toBeVisible();
    await expect(page.getByText(/Lock cleared the recovery key from this page/i)).toBeVisible();
    expect(writes).toBe(1);
  } finally {
    gate.release();
  }
});

test('a late credential response stays gated across lock until explicit reconciliation', async ({
  page,
}) => {
  const replacement = 'late credential replacement passphrase';
  await setup(page);
  await page.getByRole('button', { name: 'Vault settings' }).click();
  await page
    .getByLabel('Current master password or recovery key', { exact: true })
    .first()
    .fill(password);
  await page.getByLabel('New master password', { exact: true }).fill(replacement);
  await page.getByLabel('Confirm new master password', { exact: true }).fill(replacement);
  const gate = requestGate();
  let writes = 0;
  await page.route(wrappingUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    writes++;
    await gate.hold();
    const response = await route.fetch({ timeout: networkTimeout });
    await route.fulfill({ response });
  });
  try {
    await page.getByRole('button', { name: 'Change master password', exact: true }).click();
    await gate.waitForRequest();
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await unlock(page);
    await page.getByRole('button', { name: 'Check credential change' }).click();
    await expect(page.getByRole('alert')).toContainText(/still in progress/i);
    await expect(page.getByRole('button', { name: 'Retry credential change' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Vault settings' }).click();
    await expect(
      page.getByRole('button', { name: 'Change master password', exact: true }),
    ).toBeDisabled();
    expect(writes).toBe(1);

    gate.release();
    await expect(page.getByRole('alert')).toContainText(
      'The master password change committed before locking.',
      { timeout: networkTimeout },
    );
    await page.evaluate(() => {
      // The test owns this in-page counter.
      const tracked = window as unknown as { postLockDecrypts: number };
      tracked.postLockDecrypts = 0;
      const original = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (this: Worker, message: unknown, ...args: unknown[]) {
        if (message && typeof message === 'object' && 'request' in message) {
          const request = message.request;
          if (request && typeof request === 'object' && 'op' in request && request.op === 'decrypt')
            tracked.postLockDecrypts++;
        }
        return Reflect.apply(original, this, [message, ...args]);
      } as typeof Worker.prototype.postMessage;
    });
    await page.getByRole('button', { name: 'Check credential change' }).click();
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await expect(page.getByRole('status')).not.toContainText(/cryptographic worker failed/i);
    expect(
      await page.evaluate(() => {
        if (!('postLockDecrypts' in window) || typeof window.postLockDecrypts !== 'number')
          throw new Error('Missing decrypt counter');
        return window.postLockDecrypts;
      }),
    ).toBe(0);
    expect(writes).toBe(1);
    await unlock(page, replacement);
    await page.getByRole('button', { name: 'Check credential change' }).click();
    await expect(page.getByRole('status')).toContainText(/change was confirmed/i);
    await expect(page.getByRole('button', { name: 'Check credential change' })).toHaveCount(0);
    expect(writes).toBe(1);
  } finally {
    gate.release();
  }
});

for (const operation of ['save', 'import'] as const) {
  test(`a superseding tombstone permits warned post-lock ${operation} tracking abandonment without a write`, async ({
    page,
  }) => {
    await setup(page);
    if (operation === 'import') {
      await addNamedEntry(page, 'Backup entry for recovery', 'Existing fixture content');
      await proofPrepareImport(page);
    } else {
      await page.getByRole('button', { name: 'New entry' }).click();
      await page.getByLabel('Entry name', { exact: true }).fill('Pending recovery entry');
      await page.getByLabel('Notes', { exact: true }).fill('Draft cleared by lock');
    }
    const gate = requestGate();
    let path = '';
    let writes = 0;
    let committed = 0;
    await page.route(itemWriteUrl, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      writes++;
      path = new URL(route.request().url()).pathname;
      const response = await route.fetch({ timeout: networkTimeout });
      committed = response.status();
      await gate.hold();
      await route.abort('failed');
    });
    try {
      await page
        .getByRole('button', {
          name: operation === 'save' ? 'Save entry' : 'Validate and import',
          exact: true,
        })
        .click();
      await gate.waitForRequest();
      expect(committed).toBe(200);
      await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
      await unlock(page);

      const before = await storedVault(page);
      const id = path.split('/').pop()!;
      expect(before.items.find((item) => item.id === id)?.version).toBe(1);
      const deletion = await page.request.put(path, {
        headers: await proofSessionHeaders(page),
        data: {
          vaultId: before.metadata.id,
          expectedVersion: 1,
          expectedWrappingVersion: before.metadata.wrappingVersion,
          data: null,
        },
        timeout: networkTimeout,
      });
      expect(deletion.status()).toBe(200);
      const superseded = await storedVault(page);
      expect(superseded.items.find((item) => item.id === id)).toEqual({
        id,
        version: 2,
        data: null,
      });
      const check = page.getByRole('button', {
        name: operation === 'save' ? 'Check save status' : 'Check import status',
        exact: true,
      });
      const stop = page.getByRole('button', {
        name: operation === 'save' ? 'Stop tracking save' : 'Stop tracking import',
        exact: true,
      });
      await check.click();
      await expect(page.locator('body')).toContainText(/request is still in progress/i);
      await expect(stop).toHaveCount(0);
      expect(writes).toBe(1);

      const failed = page.waitForEvent('requestfailed', {
        predicate: (request) => new URL(request.url()).pathname === path,
        timeout: networkTimeout,
      });
      gate.release();
      await failed;
      await expect
        .poll(
          async () => {
            if (await stop.count()) return true;
            await check.click();
            return (await stop.count()) > 0;
          },
          { timeout: networkTimeout },
        )
        .toBe(true);
      expect(writes).toBe(1);
      let warning = '';
      page.once('dialog', async (dialog) => {
        warning = dialog.message();
        await dialog.dismiss();
      });
      await stop.click();
      expect(warning).toMatch(/may already have committed/i);
      expect(warning).toMatch(/does not undo anything or prove failure/i);
      await expect(stop).toBeVisible();
      expect(writes).toBe(1);

      page.once('dialog', (dialog) => dialog.accept());
      await stop.click();
      await expect(stop).toHaveCount(0);
      await expect(page.locator('body')).toContainText(/outcome remains unconfirmed/i);
      expect(writes).toBe(1);
      expect(await storedVault(page)).toEqual(superseded);
    } finally {
      gate.release();
    }
  });
}

test('a credential result settling during a stale metadata check is not overwritten', async ({
  page,
}) => {
  const replacement = 'credential result during status check';
  await setup(page);
  await page.getByRole('button', { name: 'Vault settings' }).click();
  await page
    .getByLabel('Current master password or recovery key', { exact: true })
    .first()
    .fill(password);
  await page.getByLabel('New master password', { exact: true }).fill(replacement);
  await page.getByLabel('Confirm new master password', { exact: true }).fill(replacement);
  const writeGate = requestGate();
  const readGate = requestGate();
  let holdRead = false;
  let writes = 0;
  await page.route(wrappingUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    writes++;
    await writeGate.hold();
    const response = await route.fetch({ timeout: networkTimeout });
    await route.fulfill({ response });
  });
  await page.route(metadataUrl, async (route) => {
    if (route.request().method() !== 'GET' || !holdRead) return route.continue();
    holdRead = false;
    const response = await route.fetch({ timeout: networkTimeout });
    await readGate.hold();
    await route.fulfill({ response });
  });
  try {
    await page.getByRole('button', { name: 'Change master password', exact: true }).click();
    await writeGate.waitForRequest();
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await unlock(page);
    holdRead = true;
    await page.getByRole('button', { name: 'Check credential change' }).click();
    await readGate.waitForRequest();
    await expect(page.getByRole('button', { name: 'Check credential change' })).toBeDisabled();
    writeGate.release();
    await expect(page.getByRole('alert')).toContainText(
      'The master password change committed before locking.',
      { timeout: networkTimeout },
    );
    readGate.release();
    await expect(page.getByRole('alert')).toContainText(/settled during this check/i);
    await expect(page.getByRole('button', { name: 'Retry credential change' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Check credential change' }).click();
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await expect(page.getByRole('status')).not.toContainText(/cryptographic worker failed/i);
    expect(writes).toBe(1);
    await unlock(page, replacement);
    await page.getByRole('button', { name: 'Check credential change' }).click();
    await expect(page.getByRole('status')).toContainText(/change was confirmed/i);
    expect(writes).toBe(1);
  } finally {
    writeGate.release();
    readGate.release();
  }
});

test('a post-lock exact credential retry requires unlocking its current wrapper', async ({
  page,
}) => {
  const replacement = 'post-lock exact retry password';
  await setup(page);
  await page.getByRole('button', { name: 'Vault settings' }).click();
  await page
    .getByLabel('Current master password or recovery key', { exact: true })
    .first()
    .fill(password);
  await page.getByLabel('New master password', { exact: true }).fill(replacement);
  await page.getByLabel('Confirm new master password', { exact: true }).fill(replacement);
  const attempts = await loseFirstWrite(page, wrappingUrl);
  await page.getByRole('button', { name: 'Change master password', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry credential change' })).toBeEnabled({
    timeout: networkTimeout,
  });
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await unlock(page);
  await page.getByRole('button', { name: 'Check credential change' }).click();
  await expect(page.getByRole('button', { name: 'Retry credential change' })).toBeEnabled();
  expect(attempts).toHaveLength(1);

  await page.getByRole('button', { name: 'Retry credential change' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await expect(page.getByRole('status')).not.toContainText(/cryptographic worker failed/i);
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  await unlock(page, replacement);
  await page.getByRole('button', { name: 'Check credential change' }).click();
  await expect(page.getByRole('status')).toContainText(/change was confirmed/i);
  expect(attempts).toHaveLength(2);
});
