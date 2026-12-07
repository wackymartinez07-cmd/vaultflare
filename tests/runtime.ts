import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, Response as LocalResponse } from 'miniflare';
import { decodeJwt, exportJWK, generateKeyPair, SignJWT, type JWTPayload, type JWK } from 'jose';

export const ISSUER = 'https://vaultflare-test.cloudflareaccess.com';
export const ORIGIN = 'https://vaultflare.example.test';
export const AUDIENCE = 'test-audience';

// Test-only synthesis: the worker must still authenticate the assertion itself.
export function sessionIdentity(assertion: string): string | undefined {
  try {
    const { iss, sub } = decodeJwt(assertion);
    if (typeof iss !== 'string' || typeof sub !== 'string') return undefined;
    return createHash('sha256')
      .update(JSON.stringify([iss, sub]))
      .digest('base64url');
  } catch {
    return undefined;
  }
}

export async function runtime(rate = 600, configuration: Record<string, string> = {}) {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const original = { ...(await exportJWK(publicKey)), kid: 'original', alg: 'RS256', use: 'sig' };
  const state: { keys: JWK[]; outage: boolean } = { keys: [original], outage: false };
  const compiled = await build({
    entryPoints: ['worker/index.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
  });
  const mf = new Miniflare({
    modules: true,
    script: compiled.outputFiles[0].text,
    compatibilityDate: '2026-07-29',
    bindings: {
      ACCESS_ISSUER: ISSUER,
      ACCESS_AUDIENCE: AUDIENCE,
      APP_ORIGIN: ORIGIN,
      RATE_LIMIT: String(rate),
      ...configuration,
    },
    d1Databases: ['DB'],
    serviceBindings: {
      ASSETS: () =>
        new LocalResponse('protected asset', { headers: { 'Content-Type': 'text/html' } }),
    },
    outboundService: () =>
      state.outage
        ? new LocalResponse('Unavailable', { status: 503 })
        : new LocalResponse(JSON.stringify({ keys: state.keys }), {
            headers: { 'Content-Type': 'application/json' },
          }),
  });
  const db = await mf.getD1Database('DB');
  const migration = await readFile('migrations/0001_initial.sql', 'utf8');
  for (const block of migration.split(/\n\s*\n/)) {
    const sql = block.replace(/^\s*--.*$/gm, '').trim();
    if (sql) await db.exec(sql.replaceAll('\n', ' '));
  }
  async function token(
    subject: string,
    claims: JWTPayload = {},
    signingKey = privateKey,
    kid = 'original',
  ) {
    return new SignJWT({ type: 'app', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(claims.iss ?? ISSUER)
      .setAudience(claims.aud ?? AUDIENCE)
      .setSubject(subject)
      .setIssuedAt(claims.iat ?? Math.floor(Date.now() / 1000))
      .setExpirationTime(claims.exp ?? '5m')
      .sign(signingKey);
  }
  return { mf, db, state, token, privateKey };
}
