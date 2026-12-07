import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { initialize, unlock, encryptEntry, decryptEntry } from '../src/crypto';
import {
  PAGE_SIZE,
  SESSION_HEADER,
  metadataSchema,
  pageSchema,
  sessionSchema,
  type Entry,
  type Metadata,
} from '../shared/protocol';
import { AUDIENCE, ISSUER, ORIGIN, runtime, sessionIdentity } from './runtime';

let local: Awaited<ReturnType<typeof runtime>>;
let fixture: Awaited<ReturnType<typeof initialize>>;
let ownerToken: string;
let vaultId: string;
const password = 'test master password for the vault';
const entry: Entry = {
  name: 'Sensitive title',
  username: 'private-user',
  password: 'private-password-marker',
  url: '',
  notes: '',
  folder: 'secret-folder',
  favorite: true,
  createdAt: '2026-11-15T00:00:00.000Z',
  updatedAt: '2026-11-15T00:00:00.000Z',
};

beforeAll(async () => {
  local = await runtime();
  vaultId = crypto.randomUUID();
  fixture = await initialize(password, vaultId);
});
beforeEach(async () => {
  await local.db.exec(
    'DELETE FROM vault_items; DELETE FROM vault_key_wrappings; DELETE FROM vaults; DELETE FROM request_limits;',
  );
  ownerToken = await local.token('alice');
});
afterAll(async () => {
  await local?.mf.dispose();
});

async function req(
  path: string,
  input?: unknown,
  options: {
    token?: string;
    origin?: string;
    method?: string;
    headers?: Record<string, string>;
    raw?: string;
    host?: string;
    session?: string | null;
    vaultId?: string | null;
  } = {},
) {
  const method =
    options.method ?? (input === undefined && options.raw === undefined ? 'GET' : 'PUT');
  const url = new URL(path, ORIGIN);
  const headers = new Headers({
    'Cf-Access-Jwt-Assertion': options.token ?? ownerToken,
    Origin: options.origin ?? ORIGIN,
    'Content-Type': 'application/json',
  });
  for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
  if (
    (url.pathname !== '/api/session' || method !== 'GET') &&
    options.session !== null &&
    !headers.has(SESSION_HEADER)
  ) {
    const identity =
      options.session ?? sessionIdentity(headers.get('Cf-Access-Jwt-Assertion') ?? '');
    if (identity !== undefined) headers.set(SESSION_HEADER, identity);
  }

  // Preserve explicit IDs, intentionally absent IDs, and raw/malformed bodies.
  let requestPath = path;
  if (
    method === 'GET' &&
    url.pathname === '/api/vault/items' &&
    !url.searchParams.has('vaultId') &&
    options.vaultId !== null
  ) {
    const encodedId = encodeURIComponent(options.vaultId ?? vaultId);
    requestPath += `${url.search ? '&' : '?'}vaultId=${encodedId}`;
  }
  let requestInput = input;
  if (
    method === 'PUT' &&
    (url.pathname === '/api/vault/wrappings' ||
      /^\/api\/vault\/items\/[^/]+$/.test(url.pathname)) &&
    options.raw === undefined &&
    options.vaultId !== null &&
    input !== null &&
    typeof input === 'object' &&
    !Array.isArray(input) &&
    !Object.hasOwn(input, 'vaultId')
  ) {
    requestInput = { ...input, vaultId: options.vaultId ?? vaultId };
  }
  if (
    method === 'PUT' &&
    /^\/api\/vault\/items\/[^/]+$/.test(url.pathname) &&
    options.raw === undefined &&
    requestInput !== null &&
    typeof requestInput === 'object' &&
    !Array.isArray(requestInput) &&
    !Object.hasOwn(requestInput, 'expectedWrappingVersion')
  ) {
    const id = 'vaultId' in requestInput ? requestInput.vaultId : undefined;
    const wrapping =
      typeof id === 'string'
        ? await local.db
            .prepare('SELECT version FROM vault_key_wrappings WHERE vault_id = ?')
            .bind(id)
            .first<{ version: number }>()
        : null;
    requestInput = { ...requestInput, expectedWrappingVersion: wrapping?.version ?? 1 };
  }
  return local.mf.dispatchFetch((options.host ?? ORIGIN) + requestPath, {
    method,
    headers: Object.fromEntries(headers.entries()),
    body: options.raw ?? (requestInput === undefined ? undefined : JSON.stringify(requestInput)),
  });
}
async function create(token = ownerToken, id = vaultId) {
  const vault = id === vaultId ? fixture : await initialize(password, id);
  const response = await req('/api/vault', { id, bundle: vault.bundle }, { method: 'POST', token });
  expect(response.status, await response.clone().text()).toBe(201);
  return vault;
}
async function item(id: string, version = 0) {
  return req(`/api/vault/items/${id}`, {
    expectedVersion: version,
    data: await encryptEntry(fixture.key, vaultId, id, version + 1, entry),
  });
}

async function persistedVaultState() {
  const [vaults, items, wrappings] = await Promise.all([
    local.db.prepare('SELECT id, owner, revision FROM vaults ORDER BY id').all(),
    local.db
      .prepare('SELECT vault_id, id, version, ciphertext FROM vault_items ORDER BY vault_id, id')
      .all(),
    local.db
      .prepare('SELECT vault_id, version, bundle FROM vault_key_wrappings ORDER BY vault_id')
      .all(),
  ]);
  return { vaults: vaults.results, items: items.results, wrappings: wrappings.results };
}

describe('Access validation and application protection', () => {
  it('fails closed when Access configuration is missing', async () => {
    const unconfigured = await runtime(600, { ACCESS_AUDIENCE: '' });
    try {
      const response = await unconfigured.mf.dispatchFetch(ORIGIN + '/api/vault');
      expect(response.status).toBe(503);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    } finally {
      await unconfigured.mf.dispose();
    }
  });
  it('bootstraps only authenticated, stable, opaque principal identities', async () => {
    const unauthenticated = await req('/api/session', undefined, { token: '' });
    expect(unauthenticated.status).toBe(401);
    const rogue = await generateKeyPair('RS256');
    const forged = await req('/api/session', undefined, {
      token: await local.token('alice', {}, rogue.privateKey),
    });
    expect(forged.status).toBe(401);

    const bootstrap = await req('/api/session', undefined, { session: null });
    expect(bootstrap.status).toBe(200);
    const alice = sessionSchema.parse(await bootstrap.json());
    expect(alice).toEqual({ identity: sessionIdentity(ownerToken) });
    expect(alice.identity).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const bytes = Buffer.from(alice.identity, 'base64url');
    expect(bytes).toHaveLength(32);
    expect(bytes.toString('base64url')).toBe(alice.identity);
    expect(alice.identity).not.toBe('alice');
    expect(alice.identity).not.toBe(JSON.stringify([ISSUER, 'alice']));

    const renewedToken = await local.token('alice', { email: 'new-claim@example.test' });
    expect(renewedToken).not.toBe(ownerToken);
    const renewed = await req('/api/session', undefined, { token: renewedToken });
    expect(renewed.status).toBe(200);
    expect(sessionSchema.parse(await renewed.json())).toEqual(alice);
    const bob = await local.token('bob');
    const other = await req('/api/session', undefined, { token: bob });
    expect(other.status).toBe(200);
    const bobSession = sessionSchema.parse(await other.json());
    expect(bobSession).toEqual({ identity: sessionIdentity(bob) });
    expect(bobSession.identity).not.toBe(alice.identity);
    const recovery = await req('/api/session', undefined, {
      token: bob,
      headers: { [SESSION_HEADER]: alice.identity },
    });
    expect(recovery.status).toBe(200);
    expect(sessionSchema.parse(await recovery.json())).toEqual(bobSession);

    const forbidden = await req('/api/vault', undefined, { session: null });
    expect(forbidden.status).toBe(403);
    const invalidQuery = await req('/api/session?unexpected=1', undefined, { session: null });
    expect(invalidQuery.status).toBe(400);
    for (const response of [
      bootstrap,
      recovery,
      unauthenticated,
      forged,
      forbidden,
      invalidQuery,
    ]) {
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(response.headers.get('Strict-Transport-Security')).toContain('max-age=');
    }
  });
  it('rejects missing, malformed, and changed-principal session headers', async () => {
    const aliceSession = sessionIdentity(ownerToken)!;
    const bob = await local.token('bob');
    expect((await req('/api/vault', undefined, { session: null })).status).toBe(403);
    expect((await req('/api/not-a-route', undefined, { session: null })).status).toBe(403);
    expect((await req('/api/not-a-route')).status).toBe(404);
    expect((await req('/api/vault', undefined, { headers: { [SESSION_HEADER]: '' } })).status).toBe(
      403,
    );
    expect(
      (await req('/api/vault', undefined, { headers: { [SESSION_HEADER]: 'not-a-session' } }))
        .status,
    ).toBe(403);
    expect(
      (
        await req('/api/vault', undefined, {
          headers: { 'cf-access-jwt-assertion': bob, [SESSION_HEADER]: aliceSession },
        })
      ).status,
    ).toBe(403);
    // A changed Access assertion also changes the helper's default session, unless explicitly set.
    expect(
      (await req('/api/vault', undefined, { headers: { 'cf-access-jwt-assertion': bob } })).status,
    ).toBe(200);
    expect((await req('/api/session', undefined, { method: 'HEAD', session: null })).status).toBe(
      403,
    );
    expect((await req('/api/session', undefined, { method: 'HEAD' })).status).toBe(405);
    const postWithoutSession = await req(
      '/api/session',
      {},
      {
        method: 'POST',
        session: null,
      },
    );
    expect(postWithoutSession.status).toBe(403);
    const postWithSession = await req('/api/session', {}, { method: 'POST' });
    expect(postWithSession.status).toBe(405);
    for (const response of [postWithoutSession, postWithSession]) {
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    }
  });
  it.each(['/api/vault', '/', '/assets/app.js', '/manifest.webmanifest'])(
    'requires authentication for %s',
    async (path) => {
      const response = await req(path, undefined, { token: '' });
      expect(response.status).toBe(401);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    },
  );
  it('returns CSP and protects assets even on alternate origins', async () => {
    const response = await req('/');
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect((await req('/', undefined, { host: 'https://bypass.workers.dev' })).status).toBe(403);
  });
  it('rejects forged, expired, future, wrong-issuer, wrong-audience and service tokens', async () => {
    const rogue = await generateKeyPair('RS256');
    const tokens = [
      'not-a-jwt',
      await local.token('alice', {}, rogue.privateKey),
      await local.token('alice', { exp: Math.floor(Date.now() / 1000) - 60 }),
      await local.token('alice', { iat: Math.floor(Date.now() / 1000) + 60 }),
      await local.token('alice', { nbf: Math.floor(Date.now() / 1000) + 60 }),
      await local.token('alice', { iss: 'https://evil.example' }),
      await local.token('alice', { aud: 'wrong-app' }),
      await local.token('alice', { type: 'service' }),
    ];
    for (const token of tokens)
      expect((await req('/api/vault', undefined, { token })).status).toBe(401);
  });
  it('requires expiration and rejects algorithm confusion', async () => {
    const withoutExpiry = await new SignJWT({ type: 'app' })
      .setProtectedHeader({ alg: 'RS256', kid: 'original' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject('alice')
      .setIssuedAt()
      .sign(local.privateKey);
    const hmac = await new SignJWT({ type: 'app' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject('alice')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new Uint8Array(32));
    expect((await req('/api/vault', undefined, { token: withoutExpiry })).status).toBe(401);
    expect((await req('/api/vault', undefined, { token: hmac })).status).toBe(401);
  });
  it('rejects missing/wrong origin, cross-site fetch metadata, and non-JSON writes', async () => {
    const body = { id: vaultId, bundle: fixture.bundle };
    expect(
      (await req('/api/vault', body, { method: 'POST', origin: 'https://evil.test' })).status,
    ).toBe(403);
    expect((await req('/api/vault', body, { method: 'POST', origin: '' })).status).toBe(403);
    expect(
      (
        await req('/api/vault', body, {
          method: 'POST',
          headers: { 'Sec-Fetch-Site': 'cross-site' },
        })
      ).status,
    ).toBe(403);
    expect(
      (await req('/api/vault', body, { method: 'POST', headers: { 'Content-Type': 'text/plain' } }))
        .status,
    ).toBe(400);
  });
});

describe('vault authorization, schema, and synchronization', () => {
  it('initializes once atomically, including simultaneous requests', async () => {
    expect(await (await req('/api/vault')).json()).toBeNull();
    const otherId = crypto.randomUUID();
    const other = await initialize(password, otherId);
    const results = await Promise.all(
      [
        { id: vaultId, bundle: fixture.bundle },
        { id: otherId, bundle: other.bundle },
      ].map((input) => req('/api/vault', input, { method: 'POST' })),
    );
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(
      (await local.db.prepare('SELECT count(*) AS n FROM vaults').first<{ n: number }>())!.n,
    ).toBe(1);
    expect(
      (await local.db
        .prepare('SELECT count(*) AS n FROM vault_key_wrappings')
        .first<{ n: number }>())!.n,
    ).toBe(1);
    const metadata = metadataSchema.parse(await (await req('/api/vault')).json());
    expect([vaultId, otherId]).toContain(metadata.id);
    await expect(unlock(metadata.bundle, metadata.id, password, false)).resolves.toBeDefined();
  });
  it('stores only ciphertext and verifies end-to-end item decryption', async () => {
    await create();
    const id = crypto.randomUUID();
    expect((await item(id)).status).toBe(200);
    const meta = metadataSchema.parse(await (await req('/api/vault')).json());
    expect(meta.id).toBe(vaultId);
    const key = await unlock(meta.bundle, meta.id, password, false);
    const response = await req(`/api/vault/items?revision=${meta.revision}`);
    const page = (await response.json()) as {
      items: { id: string; version: number; data: Parameters<typeof decryptEntry>[4] }[];
    };
    expect(await decryptEntry(key, meta.id, id, page.items[0].version, page.items[0].data)).toEqual(
      entry,
    );
    const stored = await local.db.prepare('SELECT * FROM vault_items').all();
    expect(JSON.stringify(stored)).not.toContain(entry.password);
    expect(JSON.stringify(stored)).not.toContain(entry.name);
    expect(JSON.stringify(stored)).not.toContain(entry.folder);
  });
  it('prevents cross-user reads, edits, deletes, wrapping changes, and ownership injection', async () => {
    await create();
    const id = crypto.randomUUID();
    await item(id);
    const bob = await local.token('bob');
    expect(await (await req('/api/vault', undefined, { token: bob })).json()).toBeNull();
    expect((await req('/api/vault/items?revision=0', undefined, { token: bob })).status).toBe(403);
    const bobId = crypto.randomUUID();
    await create(bob, bobId);
    for (const data of [null, await encryptEntry(fixture.key, vaultId, id, 2, entry)]) {
      expect(
        (
          await req(
            `/api/vault/items/${id}`,
            { expectedVersion: 1, data },
            {
              token: bob,
              vaultId: bobId,
            },
          )
        ).status,
      ).toBe(409);
    }
    // A user's wrapper update can affect only their own vault, regardless of guessed IDs.
    expect(
      (
        await req(
          '/api/vault/wrappings',
          { expectedVersion: 1, bundle: fixture.bundle, vaultId },
          { token: bob },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          '/api/vault',
          { id: vaultId, bundle: fixture.bundle, owner: 'alice' },
          { token: bob, method: 'POST' },
        )
      ).status,
    ).toBe(400);
    const page = (await (
      await req('/api/vault/items?revision=0', undefined, { token: bob, vaultId: bobId })
    ).json()) as { items: unknown[] };
    expect(page.items).toEqual([]);
    const alice = (await (await req('/api/vault')).json()) as Metadata;
    expect(alice.wrappingVersion).toBe(1);
  });
  it('rejects old-session and wrong-vault mutations without changing either vault', async () => {
    await create();
    const bob = await local.token('bob');
    const bobId = crypto.randomUUID();
    const bobFixture = await create(bob, bobId);
    const id = crypto.randomUUID();
    expect((await item(id)).status).toBe(200);
    const bobData = await encryptEntry(bobFixture.key, bobId, id, 1, { ...entry, notes: 'Bob' });
    expect(
      (
        await req(
          `/api/vault/items/${id}`,
          { vaultId: bobId, expectedVersion: 0, data: bobData },
          {
            token: bob,
          },
        )
      ).status,
    ).toBe(200);

    const newId = crypto.randomUUID();
    const changedBundle = structuredClone(fixture.bundle);
    const changedSalt = Buffer.from(changedBundle.master.kdf.salt, 'base64url');
    changedSalt[0] ^= 1;
    changedBundle.master.kdf.salt = changedSalt.toString('base64url');
    const attacks = [
      {
        name: 'create',
        path: `/api/vault/items/${newId}`,
        input: {
          vaultId,
          expectedVersion: 0,
          data: await encryptEntry(fixture.key, vaultId, newId, 1, entry),
        },
      },
      {
        name: 'update',
        path: `/api/vault/items/${id}`,
        input: {
          vaultId,
          expectedVersion: 1,
          data: await encryptEntry(fixture.key, vaultId, id, 2, { ...entry, notes: 'changed' }),
        },
      },
      {
        name: 'tombstone',
        path: `/api/vault/items/${id}`,
        input: { vaultId, expectedVersion: 1, data: null },
      },
      {
        name: 'wrapping',
        path: '/api/vault/wrappings',
        input: { vaultId, expectedVersion: 1, bundle: changedBundle },
      },
    ];
    const before = await persistedVaultState();
    const missingId = crypto.randomUUID();
    for (const scenario of [
      {
        name: 'Alice session with Bob assertion',
        session: sessionIdentity(ownerToken)!,
        id: vaultId,
      },
      { name: 'Bob session with Alice vault', session: sessionIdentity(bob)!, id: vaultId },
      { name: 'Bob session with nonexistent vault', session: sessionIdentity(bob)!, id: missingId },
    ]) {
      for (const attack of attacks) {
        const response = await req(
          attack.path,
          { ...attack.input, vaultId: scenario.id },
          { token: bob, session: scenario.session },
        );
        expect(response.status, `${scenario.name}: ${attack.name}`).toBe(403);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(await persistedVaultState(), `${scenario.name}: ${attack.name}`).toEqual(before);
      }
    }

    // A valid owned vault with an obsolete version or revision is a conflict, not a mismatch.
    expect(
      (
        await req(
          `/api/vault/items/${id}`,
          { vaultId: bobId, expectedVersion: 9, data: bobData },
          {
            token: bob,
          },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await req(
          '/api/vault/wrappings',
          { vaultId: bobId, expectedVersion: 9, bundle: bobFixture.bundle },
          { token: bob },
        )
      ).status,
    ).toBe(409);
    const stalePage = await req('/api/vault/items?revision=99', undefined, {
      token: bob,
      vaultId: bobId,
    });
    expect(stalePage.status).toBe(409);
    expect(stalePage.headers.get('Cache-Control')).toBe('no-store');
    expect(
      (await req('/api/vault/items?revision=99', undefined, { token: bob, vaultId })).status,
    ).toBe(403);
    const nonexistentPage = await req('/api/vault/items?revision=99', undefined, {
      token: bob,
      vaultId: missingId,
    });
    expect(nonexistentPage.status).toBe(403);
    expect(await persistedVaultState()).toEqual(before);
  });
  it('rejects a page identity swap even when both vault revisions are equal', async () => {
    await create();
    const bob = await local.token('bob');
    const bobId = crypto.randomUUID();
    const bobFixture = await create(bob, bobId);
    // Fill the first page with tombstones, then add a distinct decryptable final item in each vault.
    for (const id of [vaultId, bobId]) {
      await local.db
        .prepare(
          `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 25)
        INSERT INTO vault_items(vault_id, id, version, ciphertext)
        SELECT ?, '00000000-0000-4000-8000-' || printf('%012d', n), 1, NULL FROM seq`,
        )
        .bind(id)
        .run();
    }
    const lastId = '00000000-0000-4000-8000-000000000026';
    expect((await item(lastId)).status).toBe(200);
    const bobEntry = { ...entry, notes: 'Bob-only record' };
    const bobData = await encryptEntry(bobFixture.key, bobId, lastId, 1, bobEntry);
    expect(
      (
        await req(
          `/api/vault/items/${lastId}`,
          { expectedVersion: 0, data: bobData },
          {
            token: bob,
            vaultId: bobId,
          },
        )
      ).status,
    ).toBe(200);

    const aliceMetadata = metadataSchema.parse(await (await req('/api/vault')).json());
    const bobMetadata = metadataSchema.parse(
      await (await req('/api/vault', undefined, { token: bob })).json(),
    );
    expect(aliceMetadata.revision).toBe(26);
    expect(bobMetadata.revision).toBe(aliceMetadata.revision);

    const firstResponse = await req('/api/vault/items?revision=26');
    expect(firstResponse.status).toBe(200);
    const first = pageSchema.parse(await firstResponse.json());
    expect(first.items).toHaveLength(PAGE_SIZE);
    const next = `/api/vault/items?revision=${first.revision}&after=${first.items.at(-1)!.id}`;
    for (const scenario of [
      {
        name: 'old Alice header and Alice vault',
        session: sessionIdentity(ownerToken)!,
        id: vaultId,
      },
      { name: 'current Bob header and Alice vault', session: sessionIdentity(bob)!, id: vaultId },
      { name: 'old Alice header and Bob vault', session: sessionIdentity(ownerToken)!, id: bobId },
    ]) {
      const response = await req(next, undefined, {
        token: bob,
        session: scenario.session,
        vaultId: scenario.id,
      });
      expect(response.status, scenario.name).toBe(403);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    }

    const aliceResponse = await req(next);
    const bobResponse = await req(next, undefined, { token: bob, vaultId: bobId });
    expect(aliceResponse.status).toBe(200);
    expect(bobResponse.status).toBe(200);
    for (const response of [firstResponse, aliceResponse, bobResponse]) {
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    }
    const alicePage = pageSchema.parse(await aliceResponse.json());
    const bobPage = pageSchema.parse(await bobResponse.json());
    expect(alicePage.items).toHaveLength(1);
    expect(bobPage.items).toHaveLength(1);
    expect(alicePage.items[0].id).toBe(lastId);
    expect(bobPage.items[0].id).toBe(lastId);
    const aliceKey = await unlock(aliceMetadata.bundle, aliceMetadata.id, password, false);
    const bobKey = await unlock(bobMetadata.bundle, bobMetadata.id, password, false);
    expect(await decryptEntry(aliceKey, vaultId, lastId, 1, alicePage.items[0].data!)).toEqual(
      entry,
    );
    expect(await decryptEntry(bobKey, bobId, lastId, 1, bobPage.items[0].data!)).toEqual(bobEntry);
  });
  it('requires vaultId for item pages, creates, updates, tombstones, and wrappings', async () => {
    await create();
    const id = crypto.randomUUID();
    const newId = crypto.randomUUID();
    expect((await item(id)).status).toBe(200);
    const createData = await encryptEntry(fixture.key, vaultId, newId, 1, entry);
    const updateData = await encryptEntry(fixture.key, vaultId, id, 2, entry);
    const before = await persistedVaultState();
    const attempts = [
      {
        name: 'page',
        run: () => req('/api/vault/items?revision=1', undefined, { vaultId: null }),
      },
      {
        name: 'explicit empty page vaultId is not replaced',
        run: () => req('/api/vault/items?revision=1&vaultId='),
      },
      {
        name: 'create',
        run: () =>
          req(
            `/api/vault/items/${newId}`,
            { expectedVersion: 0, data: createData },
            { vaultId: null },
          ),
      },
      {
        name: 'update',
        run: () =>
          req(
            `/api/vault/items/${id}`,
            { expectedVersion: 1, data: updateData },
            { vaultId: null },
          ),
      },
      {
        name: 'tombstone',
        run: () =>
          req(`/api/vault/items/${id}`, { expectedVersion: 1, data: null }, { vaultId: null }),
      },
      {
        name: 'wrapping',
        run: () =>
          req(
            '/api/vault/wrappings',
            { expectedVersion: 1, bundle: fixture.bundle },
            { vaultId: null },
          ),
      },
      {
        name: 'explicit undefined vaultId is not filled',
        run: () =>
          req(`/api/vault/items/${id}`, { vaultId: undefined, expectedVersion: 1, data: null }),
      },
      {
        name: 'explicit null vaultId is not filled',
        run: () => req(`/api/vault/items/${id}`, { vaultId: null, expectedVersion: 1, data: null }),
      },
      {
        name: 'raw JSON is not repaired',
        run: () =>
          req('/api/vault/wrappings', undefined, {
            raw: JSON.stringify({ expectedVersion: 1, bundle: fixture.bundle }),
          }),
      },
      {
        name: 'invalid vaultId',
        run: () =>
          req(`/api/vault/items/${id}`, { vaultId: 'invalid', expectedVersion: 1, data: null }),
      },
    ];
    for (const attempt of attempts) {
      expect((await attempt.run()).status, attempt.name).toBe(400);
      expect(await persistedVaultState(), attempt.name).toEqual(before);
    }
  });
  it('rejects duplicate, unknown, and malformed page queries', async () => {
    await create();
    const queries = [
      `vaultId=${vaultId}&vaultId=${vaultId}&revision=0`,
      `vaultId=${vaultId}&revision=0&revision=0`,
      `vaultId=${vaultId}&revision=0&after=&after=`,
      `vaultId=${vaultId}&revision=0&unknown=value`,
      `vaultId=${vaultId}&revision=0&__proto__=value`,
      `vaultId=${vaultId}`,
      `vaultId=${vaultId}&revision=01`,
      `vaultId=${vaultId}&revision=-1`,
      `vaultId=${vaultId}&revision=9007199254740992`,
      `vaultId=${vaultId}&revision=0&after=bad`,
      'vaultId=bad&revision=0',
    ];
    for (const query of queries) {
      expect((await req(`/api/vault/items?${query}`)).status, query).toBe(400);
    }
    expect((await req(`/api/vault/items?vaultId=${vaultId}&revision=0&after=`)).status).toBe(200);
    expect((await req('/api/session?unknown=1&unknown=2')).status).toBe(400);
    expect((await req('/api/vault?unknown=1')).status).toBe(400);
    expect(
      (
        await req('/api/vault/wrappings?unknown=1', {
          expectedVersion: 1,
          bundle: fixture.bundle,
        })
      ).status,
    ).toBe(400);
    const metadata = metadataSchema.parse(await (await req('/api/vault')).json());
    expect(metadata.revision).toBe(0);
    expect(metadata.wrappingVersion).toBe(1);
  });
  it('allows exactly one concurrent update and rejects stale replay', async () => {
    await create();
    const id = crypto.randomUUID();
    await item(id);
    const results = await Promise.all([item(id, 1), item(id, 1)]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect((await item(id, 1)).status).toBe(409);
    const meta = (await (await req('/api/vault')).json()) as Metadata;
    expect(meta.revision).toBe(2); // A failed conditional update must not advance it.
  });
  it('retains tombstones and cannot resurrect a deleted record with stale writes', async () => {
    await create();
    const id = crypto.randomUUID();
    await item(id);
    const result = await req(`/api/vault/items/${id}`, { expectedVersion: 1, data: null });
    expect(result.status).toBe(200);
    expect((await item(id)).status).toBe(409);
    expect((await item(id, 1)).status).toBe(409);
    expect((await item(id, 2)).status).toBe(409);
    const page = (await (await req('/api/vault/items?revision=2')).json()) as { items: unknown[] };
    expect(page.items).toEqual([{ id, version: 2, data: null }]);
  });
  it('resolves simultaneous edit/delete with one accepted operation', async () => {
    await create();
    const id = crypto.randomUUID();
    await item(id);
    const results = await Promise.all([
      item(id, 1),
      req(`/api/vault/items/${id}`, { expectedVersion: 1, data: null }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
  });
  it('invalidates stale snapshot cursors and provides ordered, bounded pages', async () => {
    await create();
    for (let index = 0; index < 26; index++) await item(crypto.randomUUID());
    const page = (await (await req('/api/vault/items?revision=26')).json()) as {
      items: { id: string }[];
    };
    expect(page.items).toHaveLength(25);
    const after = page.items.at(-1)!.id;
    expect(page.items.map((item) => item.id)).toEqual(page.items.map((item) => item.id).sort());
    const second = (await (await req(`/api/vault/items?revision=26&after=${after}`)).json()) as {
      items: unknown[];
    };
    expect(second.items).toHaveLength(1);
    await item(crypto.randomUUID());
    expect((await req(`/api/vault/items?revision=26&after=${after}`)).status).toBe(409);
  });
  it('updates wrappers atomically and detects simultaneous rotations', async () => {
    await create();
    const results = await Promise.all(
      Array.from({ length: 2 }, () =>
        req('/api/vault/wrappings', { expectedVersion: 1, bundle: fixture.bundle }),
      ),
    );
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const meta = (await (await req('/api/vault')).json()) as Metadata;
    expect(meta.wrappingVersion).toBe(2);
    expect(meta.revision).toBe(1);
  });
  it('rejects stale item writes after the vault wrapping changes to a different key', async () => {
    await create();
    const existingId = crypto.randomUUID();
    const newId = crypto.randomUUID();
    expect((await item(existingId)).status).toBe(200);
    const oldCreate = await encryptEntry(fixture.key, vaultId, newId, 1, entry);
    const oldUpdate = await encryptEntry(fixture.key, vaultId, existingId, 2, entry);
    const replacement = await initialize(password, vaultId);
    expect(
      (
        await req('/api/vault/wrappings', {
          expectedVersion: 1,
          bundle: replacement.bundle,
        })
      ).status,
    ).toBe(200);
    const metadata = metadataSchema.parse(await (await req('/api/vault')).json());
    expect(metadata.wrappingVersion).toBe(2);
    const replacementKey = await unlock(metadata.bundle, metadata.id, password, false);
    const before = await persistedVaultState();
    const staleWrites = [
      { name: 'create', id: newId, version: 0, data: oldCreate },
      { name: 'update', id: existingId, version: 1, data: oldUpdate },
      { name: 'tombstone', id: existingId, version: 1, data: null },
    ];
    for (const write of staleWrites) {
      const response = await req(`/api/vault/items/${write.id}`, {
        expectedVersion: write.version,
        expectedWrappingVersion: 1,
        data: write.data,
      });
      expect(response.status, write.name).toBe(409);
      expect(await persistedVaultState(), write.name).toEqual(before);
    }
    for (const expectedWrappingVersion of [undefined, 0, -1, 1.5, '2']) {
      const response = await req(`/api/vault/items/${existingId}`, {
        expectedVersion: 1,
        expectedWrappingVersion,
        data: oldUpdate,
      });
      expect(response.status, String(expectedWrappingVersion)).toBe(400);
      expect(await persistedVaultState()).toEqual(before);
    }
    const newCreate = await encryptEntry(replacementKey, vaultId, newId, 1, entry);
    const newUpdate = await encryptEntry(replacementKey, vaultId, existingId, 2, entry);
    expect(
      (
        await req(`/api/vault/items/${newId}`, {
          expectedVersion: 0,
          expectedWrappingVersion: 2,
          data: newCreate,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req(`/api/vault/items/${existingId}`, {
          expectedVersion: 1,
          expectedWrappingVersion: 2,
          data: newUpdate,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req(`/api/vault/items/${existingId}`, {
          expectedVersion: 2,
          expectedWrappingVersion: 2,
          data: null,
        })
      ).status,
    ).toBe(200);
    const automaticId = crypto.randomUUID();
    expect(
      (
        await req(`/api/vault/items/${automaticId}`, {
          expectedVersion: 0,
          data: await encryptEntry(replacementKey, vaultId, automaticId, 1, entry),
        })
      ).status,
    ).toBe(200);
  });
  it('rejects plaintext fields, malformed inputs, invalid KDFs and oversized bodies', async () => {
    await create();
    const id = crypto.randomUUID();
    expect(
      (await req(`/api/vault/items/${id}`, { expectedVersion: 0, password: 'plaintext' })).status,
    ).toBe(400);
    expect((await req(`/api/vault/items/${id}`, { expectedVersion: -1, data: null })).status).toBe(
      400,
    );
    expect(
      (await req('/api/vault/items/not-an-id', { expectedVersion: 0, data: null })).status,
    ).toBe(400);
    expect((await req('/api/vault/items?revision=-1')).status).toBe(400);
    expect((await req('/api/vault/items?revision=0&after=bad')).status).toBe(400);
    expect((await req('/api/vault/wrappings', undefined, { raw: '{' })).status).toBe(400);
    const bad = structuredClone(fixture.bundle);
    Object.assign(bad.master.kdf, { iterations: 0 });
    expect((await req('/api/vault/wrappings', { expectedVersion: 1, bundle: bad })).status).toBe(
      400,
    );
    expect((await req('/api/vault/wrappings', undefined, { raw: 'x'.repeat(32769) })).status).toBe(
      413,
    );
  });
  it('enforces principal rate limiting and supplies Retry-After', async () => {
    // Populate a saturated counter rather than doing hundreds of redundant requests.
    await local.db
      .prepare('INSERT INTO request_limits VALUES (?, ?, ?)')
      .bind(JSON.stringify([ISSUER, 'alice']), Math.floor(Date.now() / 60000), 600)
      .run();
    const deniedBootstrap = await req('/api/session', undefined, { session: null });
    const denied = await req('/api/vault');
    for (const response of [deniedBootstrap, denied]) {
      expect(response.status).toBe(429);
      const retryAfter = Number(response.headers.get('Retry-After'));
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(60);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    }
    const bob = await local.token('bob');
    const bootstrap = await req('/api/session', undefined, { token: bob });
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.headers.get('Cache-Control')).toBe('no-store');
    expect((await req('/api/vault', undefined, { token: bob })).status).toBe(200);
    expect((await req('/api/vault', undefined, { token: bob, session: 'invalid' })).status).toBe(
      403,
    );
    const counter = await local.db
      .prepare('SELECT requests FROM request_limits WHERE owner = ?')
      .bind(JSON.stringify([ISSUER, 'bob']))
      .first<{ requests: number }>();
    expect(counter?.requests).toBe(2);
  });
  it('rejects a mismatched session before charging even a saturated principal', async () => {
    const bob = await local.token('bob');
    const owner = JSON.stringify([ISSUER, 'bob']);
    const bucket = Math.floor(Date.now() / 60000) + 2;
    await local.db
      .prepare('INSERT INTO request_limits VALUES (?, ?, ?)')
      .bind(owner, bucket, 600)
      .run();
    const aliceIdentity = sessionIdentity(ownerToken);
    expect(aliceIdentity).toBeDefined();
    const mismatch = { token: bob, session: aliceIdentity! };
    expect((await req('/api/vault', undefined, mismatch)).status).toBe(403);
    await local.db
      .prepare('UPDATE request_limits SET requests = 599 WHERE owner = ?')
      .bind(owner)
      .run();
    expect((await req('/api/vault', undefined, mismatch)).status).toBe(403);
    expect((await req('/api/vault', undefined, { token: bob })).status).toBe(200);
    expect(
      await local.db
        .prepare('SELECT bucket, requests FROM request_limits WHERE owner = ?')
        .bind(owner)
        .first(),
    ).toEqual({ bucket, requests: 600 });
  });
  it('keeps limiter buckets monotonic and does not update a saturated row on 429', async () => {
    const owner = JSON.stringify([ISSUER, 'alice']);
    const futureBucket = Math.floor(Date.now() / 60000) + 2;
    await local.db
      .prepare('INSERT INTO request_limits VALUES (?, ?, ?)')
      .bind(owner, futureBucket, 599)
      .run();
    await local.db.prepare('CREATE TABLE limiter_update_audit (marker INTEGER)').run();
    try {
      await local.db
        .prepare(
          `CREATE TRIGGER limiter_update_audit_trigger AFTER UPDATE ON request_limits
           BEGIN INSERT INTO limiter_update_audit VALUES (1); END`,
        )
        .run();
      // A worker whose clock is behind the stored bucket must consume the
      // existing budget rather than resetting it to a new minute.
      expect((await req('/api/session', undefined, { session: null })).status).toBe(200);
      const started = Date.now();
      const denied = await req('/api/session', undefined, { session: null });
      const ended = Date.now();
      expect(denied.status).toBe(429);
      const delay = Number(denied.headers.get('Retry-After'));
      expect(delay).toBeGreaterThanOrEqual(Math.ceil(((futureBucket + 1) * 60000 - ended) / 1000));
      expect(delay).toBeLessThanOrEqual(Math.ceil(((futureBucket + 1) * 60000 - started) / 1000));
      expect((await req('/api/session', undefined, { session: null })).status).toBe(429);
      expect(
        await local.db
          .prepare('SELECT bucket, requests FROM request_limits WHERE owner = ?')
          .bind(owner)
          .first(),
      ).toEqual({ bucket: futureBucket, requests: 600 });
      expect(
        await local.db.prepare('SELECT COUNT(*) AS count FROM limiter_update_audit').first(),
      ).toEqual({ count: 1 });

      // A genuinely newer minute still opens a fresh budget.
      await local.db
        .prepare('UPDATE request_limits SET bucket = ? WHERE owner = ?')
        .bind(Math.floor(Date.now() / 60000) - 1, owner)
        .run();
      const beforeRollover = Math.floor(Date.now() / 60000);
      expect((await req('/api/session', undefined, { session: null })).status).toBe(200);
      const rolled = await local.db
        .prepare('SELECT bucket, requests FROM request_limits WHERE owner = ?')
        .bind(owner)
        .first<{ bucket: number; requests: number }>();
      expect(rolled?.requests).toBe(1);
      expect(rolled?.bucket).toBeGreaterThanOrEqual(beforeRollover);
      expect(rolled?.bucket).toBeLessThanOrEqual(Math.floor(Date.now() / 60000));
    } finally {
      await local.db.prepare('DROP TRIGGER IF EXISTS limiter_update_audit_trigger').run();
      await local.db.prepare('DROP TABLE IF EXISTS limiter_update_audit').run();
    }
  });
  it('admits only one concurrent request into the final limiter slot', async () => {
    const owner = JSON.stringify([ISSUER, 'alice']);
    const bucket = Math.floor(Date.now() / 60000) + 2;
    await local.db
      .prepare('INSERT INTO request_limits VALUES (?, ?, ?)')
      .bind(owner, bucket, 599)
      .run();
    const responses = await Promise.all([
      req('/api/session', undefined, { session: null }),
      req('/api/session', undefined, { session: null }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 429]);
    expect(
      await local.db
        .prepare('SELECT bucket, requests FROM request_limits WHERE owner = ?')
        .bind(owner)
        .first(),
    ).toEqual({ bucket, requests: 600 });
  });
  it('bounds vault capacity including tombstones while allowing existing-item edits', async () => {
    await create();
    const id = crypto.randomUUID();
    await item(id);
    await local.db
      .prepare(
        `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 999)
      INSERT INTO vault_items(vault_id, id, version, ciphertext)
      SELECT ?, '00000000-0000-4000-8000-' || printf('%012d', n), 1, NULL FROM seq`,
      )
      .bind(vaultId)
      .run();
    expect((await item(crypto.randomUUID())).status).toBe(409);
    expect((await item(id, 1)).status).toBe(200);
  });
  it('refreshes JWKS for a rotated key and fails closed when an unknown key cannot be fetched', async () => {
    const rotated = await generateKeyPair('RS256');
    local.state.keys.push({
      ...(await exportJWK(rotated.publicKey)),
      kid: 'rotated',
      alg: 'RS256',
      use: 'sig',
    });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const token = await local.token('alice', {}, rotated.privateKey, 'rotated');
    expect((await req('/api/vault', undefined, { token })).status).toBe(200);
    local.state.outage = true;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const unknown = await local.token('alice', {}, rotated.privateKey, 'unknown');
    try {
      expect((await req('/api/vault', undefined, { token: unknown })).status).toBe(401);
    } finally {
      local.state.outage = false;
    }
  });
});
