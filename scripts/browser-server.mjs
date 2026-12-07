// TEST FIXTURE ONLY. Never deploy: this local gateway supplies test identity JWTs.
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

const key = process.env.VAULTFLARE_FIXTURE_KEY;
const cert = process.env.VAULTFLARE_FIXTURE_CERT;
if (!!key !== !!cert) throw new Error('Set both fixture TLS paths.');
const tls = key ? { key: await readFile(key), cert: await readFile(cert) } : null;
// Firefox blocks 4190 (ManageSieve). Use an ordinary high HTTPS port.
const port = tls ? 44990 : 4173;
const origin = `${tls ? 'https' : 'http'}://127.0.0.1:${port}`;
const issuer = 'https://browser-test.cloudflareaccess.com';
const startupStarted = performance.now();
function startPhase(name) {
  const started = performance.now();
  console.error(`[browser-server] ${name}: starting (+${Math.round(started - startupStarted)}ms)`);
  return () =>
    console.error(`[browser-server] ${name}: done (${Math.round(performance.now() - started)}ms)`);
}
const finishKeys = startPhase('key generation');
const { privateKey, publicKey } = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'browser', alg: 'RS256', use: 'sig' };
finishKeys();
const finishWorker = startPhase(process.env.CI ? 'CI worker artifact' : 'local worker bundle');
let workerScript;
if (process.env.CI) {
  try {
    workerScript = await readFile('build/worker.js', 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(
        'CI worker artifact build/worker.js is missing; build it in this job before starting the browser fixture.',
        { cause: error },
      );
    }
    throw error;
  }
} else {
  const { build } = await import('esbuild');
  const worker = await build({
    entryPoints: ['worker/index.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
  });
  workerScript = worker.outputFiles[0].text;
}
finishWorker();
const mime = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
};
const root = resolve('dist');
const finishRuntimeImport = startPhase('Miniflare runtime import');
const { Miniflare, Response: LocalResponse } = await import('miniflare');
finishRuntimeImport();
const finishMiniflare = startPhase('Miniflare/D1 readiness');
const mf = new Miniflare({
  modules: true,
  script: workerScript,
  compatibilityDate: '2026-07-29',
  bindings: {
    ACCESS_ISSUER: issuer,
    ACCESS_AUDIENCE: 'browser-tests',
    APP_ORIGIN: origin,
    RATE_LIMIT: '600',
  },
  d1Databases: ['DB'],
  outboundService: () =>
    new LocalResponse(JSON.stringify({ keys: [jwk] }), {
      headers: { 'Content-Type': 'application/json' },
    }),
  serviceBindings: {
    ASSETS: async (request) => {
      const relative = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, '');
      let file = resolve(root, relative || 'index.html');
      if (!file.startsWith(root + '/')) return new LocalResponse('Forbidden', { status: 403 });
      let data;
      try {
        data = await readFile(file);
      } catch {
        file = resolve(root, 'index.html');
        data = await readFile(file);
      }
      return new LocalResponse(data, {
        headers: { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' },
      });
    },
  },
});
const db = await mf.getD1Database('DB');
finishMiniflare();
const finishMigrations = startPhase('D1 migrations');
for (const block of (await readFile('migrations/0001_initial.sql', 'utf8')).split(/\n\s*\n/)) {
  const sql = block.replace(/^\s*--.*$/gm, '').trim();
  if (sql) await db.exec(sql.replaceAll('\n', ' '));
}
finishMigrations();
const injectedFailures = new Set();
const respond = async (req, res) => {
  try {
    const subject =
      /fixture-user=([a-z0-9-]+)/.exec(req.headers.cookie ?? '')?.[1] ?? 'default-test';
    const mode = tls ? /fixture-mode=([a-z-]+)/.exec(req.headers.cookie ?? '')?.[1] : null;
    if (mode === 'expired' && req.url.startsWith('/api/')) {
      res.writeHead(302, { Location: 'https://127.0.0.1:4192/' });
      res.end();
      return;
    }
    const token = await new SignJWT({ type: 'app' })
      .setProtectedHeader({ alg: 'RS256', kid: 'browser' })
      .setIssuer(issuer)
      .setAudience('browser-tests')
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 32768) throw new Error('Large test request');
      chunks.push(chunk);
    }
    const failureKey = `${subject}:${mode}:${req.url}`;
    const simulate =
      req.method === 'PUT' &&
      req.url.startsWith('/api/vault/items/') &&
      (mode === 'drop-before' || mode === 'drop-after') &&
      !injectedFailures.has(failureKey);
    const disconnect = () => {
      injectedFailures.add(failureKey);
      // Drop the upstream response without an implicit browser TCP retry.
      res.writeHead(503);
      res.end('Synthetic gateway failure');
    };
    if (simulate && mode === 'drop-before') {
      disconnect();
      return;
    }
    const response = await mf.dispatchFetch(origin + req.url, {
      method: req.method,
      headers: { ...req.headers, 'Cf-Access-Jwt-Assertion': token },
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks),
    });
    if (simulate && response.ok) {
      disconnect();
      return;
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    res.writeHead(500);
    res.end('Test gateway failed');
  }
};
const server = tls ? createHttpsServer(tls, respond) : createServer(respond);
const stopSites = tls ? await (await import('./extension-sites.mjs')).serveSites(tls) : null;
const finishListening = startPhase('listening');
server.listen(port, '127.0.0.1', () => {
  finishListening();
  console.log(`Test-only gateway listening on ${origin}`);
});
async function close() {
  server.close();
  stopSites?.();
  await mf.dispose();
  process.exit(0);
}
process.on('SIGTERM', close);
process.on('SIGINT', close);
