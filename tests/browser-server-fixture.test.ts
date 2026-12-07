import { it as test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const serverPath = resolve('scripts/browser-server.mjs');

test('CI reports a missing worker artifact without starting a backend', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'browser-fixture-'));
  try {
    const result = spawnSync(process.execPath, [serverPath], {
      cwd,
      env: { ...process.env, CI: '1' },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /CI worker artifact build\/worker\.js is missing/);
    assert.match(result.stderr, /key generation: starting/);
    assert.match(result.stderr, /CI worker artifact: starting/);
    assert.doesNotMatch(result.stderr, /Miniflare\/D1 readiness: starting/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('fixture uses the CI artifact and bundles fresh source only locally', async () => {
  const source = await readFile(serverPath, 'utf8');
  assert.doesNotMatch(source, /import\s+\{\s*build\s*\}\s+from\s+['"]esbuild['"]/);
  assert.match(
    source,
    /if \(process\.env\.CI\)\s*\{[\s\S]*?readFile\('build\/worker\.js', 'utf8'\)[\s\S]*?\} else \{\s*const \{ build \} = await import\('esbuild'\)/,
  );
  assert.match(
    source,
    /entryPoints: \['worker\/index\.ts'\],[\s\S]*?bundle: true,[\s\S]*?format: 'esm',[\s\S]*?platform: 'browser',[\s\S]*?write: false/,
  );
  assert.match(source, /script: workerScript/);
  for (const phase of [
    'key generation',
    'CI worker artifact',
    'local worker bundle',
    'Miniflare/D1 readiness',
    'D1 migrations',
    'listening',
  ]) {
    assert.ok(source.includes(`'${phase}'`), `missing startup phase: ${phase}`);
  }
});

test('only the web server startup timeout has the extended CI budget', async () => {
  const config = await readFile('playwright.config.ts', 'utf8');
  assert.match(config, /timeout: ci \? 180000 : 60000/);
  assert.match(config, /expect: \{ timeout: ci \? 30000 : 5000 \}/);
  assert.match(config, /retries: 0/);
  assert.match(config, /webServer:\s*\{[\s\S]*?timeout: ci \? 90000 : 30000/);
});
