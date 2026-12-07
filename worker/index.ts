import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import {
  MAX_ITEMS,
  PAGE_SIZE,
  SESSION_HEADER,
  idSchema,
  initializeSchema,
  mutateSchema,
  pageQuerySchema,
  rotateSchema,
} from '../shared/protocol';

type Bindings = {
  DB: D1Database;
  ASSETS: Fetcher;
  ACCESS_ISSUER: string;
  ACCESS_AUDIENCE: string;
  APP_ORIGIN: string;
  RATE_LIMIT?: string;
};
type Variables = { owner: string };
const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
const jwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const bad = (status: 400 | 401 | 403 | 409 | 413 | 429 | 503, message: string): never => {
  throw new HTTPException(status, { message });
};
const json = <T>(value: string): T => JSON.parse(value) as T;

async function sessionIdentity(owner: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(owner));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function noQuery(request: Request): void {
  if (new URL(request.url).search) bad(400, 'Invalid query');
}

function noBody(request: Request): void {
  if (request.body !== null) bad(400, 'Unexpected request body');
}

function pageQuery(request: Request): z.infer<typeof pageQuerySchema> {
  const values: Record<string, string> = Object.create(null);
  for (const [key, value] of new URL(request.url).searchParams) {
    if (Object.hasOwn(values, key)) bad(400, 'Invalid query');
    values[key] = value;
  }
  const parsed = pageQuerySchema.safeParse(values);
  if (!parsed.success) return bad(400, 'Invalid query');
  return parsed.data;
}

// The conditional write and the ownership check run in one D1 transaction.
// Every mutation also contains the ownership predicate itself, so an absent
// or mismatched vault cannot be modified even during a concurrent change.
async function ownedMutation(
  db: D1Database,
  owner: string,
  vaultId: string,
  statement: D1PreparedStatement,
) {
  const [result, owned] = await db.batch<{ version: number }>([
    statement,
    db.prepare('SELECT 1 AS version FROM vaults WHERE id = ? AND owner = ?').bind(vaultId, owner),
  ]);
  if (!owned.results.length) bad(403, 'Session or vault mismatch');
  return result.results[0];
}

async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json')
    bad(400, 'JSON required');
  if (!request.body) bad(400, 'Request body required');
  const reader = request.body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 32768) {
      await reader.cancel();
      bad(413, 'Request too large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return schema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch {
    return bad(400, 'Invalid request');
  }
}

app.use('*', async (c, next) => {
  await next();
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  );
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  c.header('Strict-Transport-Security', 'max-age=31536000');
  c.header('Cache-Control', 'no-store');
});

app.use('*', async (c, next) => {
  const { ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, APP_ORIGIN: origin } = c.env;
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer ?? '') || !audience || !origin)
    bad(503, 'Authentication is not configured');
  if (new URL(c.req.url).origin !== origin) bad(403, 'Unexpected application origin');
  // Authentication applies to assets too. Direct origin/preview access never serves the app.
  const token = c.req.header('Cf-Access-Jwt-Assertion');
  if (!token || token.length > 16384) bad(401, 'Authentication required');
  try {
    let keys = jwks.get(issuer);
    if (!keys) {
      keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`), {
        timeoutDuration: 3000,
        cooldownDuration: 1000,
        cacheMaxAge: 300000,
      });
      jwks.set(issuer, keys);
    }
    const { payload } = await jwtVerify(token!, keys, {
      issuer,
      audience,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub'],
      clockTolerance: 5,
    });
    if (
      typeof payload.sub !== 'string' ||
      !payload.sub ||
      payload.sub.length > 200 ||
      payload.type !== 'app' ||
      (payload.iat ?? Infinity) > Date.now() / 1000 + 5
    )
      bad(401, 'Invalid identity');
    c.set('owner', JSON.stringify([issuer, payload.sub]));
  } catch {
    bad(401, 'Authentication required');
  }
  if (!['GET', 'HEAD'].includes(c.req.method)) {
    if (c.req.header('Origin') !== origin || c.req.header('Sec-Fetch-Site') === 'cross-site')
      bad(403, 'Same-origin request required');
  }
  await next();
});

app.use('/api/*', async (c, next) => {
  // Only the authenticated bootstrap GET is exempt from session binding.
  if (c.req.method !== 'GET' || c.req.path !== '/api/session') {
    if (c.req.header(SESSION_HEADER) !== (await sessionIdentity(c.get('owner'))))
      bad(403, 'Session or vault mismatch');
  }
  const configured = Number(c.env.RATE_LIMIT ?? 90);
  const limit =
    Number.isInteger(configured) && configured >= 10 && configured <= 600 ? configured : 90;
  // A stale clock must not rewind a bucket or grant a fresh budget. Once the
  // budget is spent, return no row without updating the saturated counter.
  const counter = await c.env.DB.prepare(
    `
    INSERT INTO request_limits(owner, bucket, requests) VALUES (?, ?, 1)
    ON CONFLICT(owner) DO UPDATE SET
      requests = CASE WHEN excluded.bucket <= request_limits.bucket THEN requests + 1 ELSE 1 END,
      bucket = max(request_limits.bucket, excluded.bucket)
    WHERE excluded.bucket > request_limits.bucket OR request_limits.requests < ?
    RETURNING requests
  `,
  )
    .bind(c.get('owner'), Math.floor(Date.now() / 60000), limit)
    .first<{ requests: number }>();
  if (!counter || counter.requests > limit) {
    const current = await c.env.DB.prepare('SELECT bucket FROM request_limits WHERE owner = ?')
      .bind(c.get('owner'))
      .first<{ bucket: number }>();
    const now = Date.now();
    const bucket = current?.bucket ?? Math.floor(now / 60000);
    c.header('Retry-After', String(Math.max(1, Math.ceil(((bucket + 1) * 60000 - now) / 1000))));
    bad(429, 'Too many requests');
  }
  if (c.req.method === 'HEAD') return c.json({ error: 'Method not allowed' }, 405);
  await next();
});

app.get('/api/session', async (c) => {
  noQuery(c.req.raw);
  noBody(c.req.raw);
  return c.json({ identity: await sessionIdentity(c.get('owner')) });
});
app.all('/api/session', (c) => c.json({ error: 'Method not allowed' }, 405));

app.get('/api/vault', async (c) => {
  noQuery(c.req.raw);
  noBody(c.req.raw);
  const row = await c.env.DB.prepare(
    `
    SELECT v.id, v.revision, w.version AS wrappingVersion, w.bundle
    FROM vaults v JOIN vault_key_wrappings w ON w.vault_id = v.id WHERE v.owner = ?
  `,
  )
    .bind(c.get('owner'))
    .first<{ id: string; revision: number; wrappingVersion: number; bundle: string }>();
  return c.json(row ? { ...row, bundle: json(row.bundle) } : null);
});

app.post('/api/vault', async (c) => {
  noQuery(c.req.raw);
  const input = await body(c.req.raw, initializeSchema);
  try {
    await c.env.DB.batch([
      c.env.DB.prepare('INSERT INTO vaults(id, owner) VALUES (?, ?)').bind(
        input.id,
        c.get('owner'),
      ),
      c.env.DB.prepare(
        'INSERT INTO vault_key_wrappings(vault_id, version, bundle) VALUES (?, 1, ?)',
      ).bind(input.id, JSON.stringify(input.bundle)),
    ]);
  } catch (error) {
    if (String(error).includes('UNIQUE constraint failed')) bad(409, 'Vault already exists');
    throw error;
  }
  return c.json({ id: input.id }, 201);
});

app.get('/api/vault/items', async (c) => {
  noBody(c.req.raw);
  const { vaultId, revision, after } = pageQuery(c.req.raw);
  // The outer revision and ordered page are observed in the same SQLite statement.
  const row = await c.env.DB.prepare(
    `
    SELECT v.revision, COALESCE((SELECT json_group_array(json_object(
      'id', page.id, 'version', page.version, 'data', json(page.ciphertext)))
      FROM (SELECT id, version, ciphertext FROM vault_items
            WHERE vault_id = v.id AND id > ? ORDER BY id LIMIT ?) page), '[]') AS items
    FROM vaults v WHERE v.owner = ? AND v.id = ?
  `,
  )
    .bind(after, PAGE_SIZE, c.get('owner'), vaultId)
    .first<{ revision: number; items: string }>();
  if (!row) bad(403, 'Session or vault mismatch');
  if (row!.revision !== revision) bad(409, 'Vault changed during synchronization');
  return c.json({ revision: row!.revision, items: json(row!.items) });
});

app.put('/api/vault/items/:id', async (c) => {
  noQuery(c.req.raw);
  if (!idSchema.safeParse(c.req.param('id')).success) bad(400, 'Invalid item ID');
  const input = await body(c.req.raw, mutateSchema);
  if (input.expectedVersion === 0 && !input.data) bad(400, 'Cannot create a tombstone');
  const ciphertext = input.data ? JSON.stringify(input.data) : null;
  const owner = c.get('owner');
  const id = c.req.param('id');
  const statement =
    input.expectedVersion === 0
      ? c.env.DB.prepare(
          `INSERT INTO vault_items(vault_id, id, version, ciphertext)
        SELECT id, ?, 1, ? FROM vaults v WHERE owner = ? AND id = ?
        AND EXISTS (SELECT 1 FROM vault_key_wrappings w
                    WHERE w.vault_id = v.id AND w.version = ?)
        AND (SELECT count(*) FROM vault_items WHERE vault_id = v.id) < ?
        ON CONFLICT(vault_id, id) DO NOTHING RETURNING version`,
        ).bind(id, ciphertext, owner, input.vaultId, input.expectedWrappingVersion, MAX_ITEMS)
      : c.env.DB.prepare(
          `UPDATE vault_items SET ciphertext = ?, version = version + 1
        WHERE id = ? AND version = ? AND ciphertext IS NOT NULL
        AND vault_id = ? AND EXISTS (
          SELECT 1 FROM vaults v JOIN vault_key_wrappings w ON w.vault_id = v.id
          WHERE v.id = vault_items.vault_id AND v.owner = ? AND w.version = ?
        ) RETURNING version`,
        ).bind(
          ciphertext,
          id,
          input.expectedVersion,
          input.vaultId,
          owner,
          input.expectedWrappingVersion,
        );
  const row = await ownedMutation(c.env.DB, owner, input.vaultId, statement);
  if (!row) bad(409, 'Item or vault credentials changed, or vault capacity was reached');
  return c.json(row!);
});

app.put('/api/vault/wrappings', async (c) => {
  noQuery(c.req.raw);
  const input = await body(c.req.raw, rotateSchema);
  const owner = c.get('owner');
  const statement = c.env.DB.prepare(
    `UPDATE vault_key_wrappings SET bundle = ?, version = version + 1
    WHERE vault_id = ? AND version = ? AND EXISTS (
      SELECT 1 FROM vaults v WHERE v.id = vault_key_wrappings.vault_id AND v.owner = ?
    ) RETURNING version`,
  ).bind(JSON.stringify(input.bundle), input.vaultId, input.expectedVersion, owner);
  const row = await ownedMutation(c.env.DB, owner, input.vaultId, statement);
  if (!row) bad(409, 'Vault credentials changed on another device');
  return c.json(row!);
});

app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));
app.get('*', async (c) => c.env.ASSETS.fetch(c.req.raw));
app.onError((error, c) => {
  if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
  // Never log requests, tokens, payloads, or exception details that may contain inputs.
  return c.json({ error: 'Request failed; retry safely' }, 503);
});
export default app;
