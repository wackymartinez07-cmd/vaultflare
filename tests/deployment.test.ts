import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/check-config.mjs', import.meta.url));
const source = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
const directories: string[] = [];
const configured = {
  CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
  CLOUDFLARE_API_TOKEN: 'synthetic-test-credential-never-sent-to-cloudflare',
  VAULTFLARE_APP_ORIGIN: 'https://vault.staging.example.com',
  VAULTFLARE_ACCESS_ISSUER: 'https://test-team.cloudflareaccess.com',
  VAULTFLARE_ACCESS_AUDIENCE: 'b'.repeat(64),
  VAULTFLARE_D1_DATABASE_ID: '12345678-1234-1234-1234-123456789abc',
};
const productionConfigured = {
  ...configured,
  VAULTFLARE_APP_ORIGIN: 'https://vault.production.example.com',
  VAULTFLARE_ACCESS_AUDIENCE: 'c'.repeat(64),
  VAULTFLARE_D1_DATABASE_ID: '87654321-4321-4321-4321-cba987654321',
  VAULTFLARE_ACCESS_ALLOWED_EMAIL: 'owner@example.com',
};

function deploymentEnv(target: string, overrides: Record<string, string | undefined> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('CLOUDFLARE_') || key.startsWith('VAULTFLARE_')) delete env[key];
  }
  return Object.assign(env, target === 'production' ? productionConfigured : configured, overrides);
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function prepare(
  overrides: Record<string, string | undefined> = {},
  content = source,
  target = 'staging',
  withWorker = true,
) {
  const cwd = mkdtempSync(join(tmpdir(), 'vaultflare-deployment-'));
  directories.push(cwd);
  writeFileSync(join(cwd, 'wrangler.jsonc'), content);
  if (withWorker) {
    mkdirSync(join(cwd, 'build'), { recursive: true });
    writeFileSync(join(cwd, 'build', 'worker.js'), 'export default {};\n');
  }
  const result = spawnSync(process.execPath, [script, target, '--write'], {
    cwd,
    env: deploymentEnv(target, overrides),
    encoding: 'utf8',
    timeout: 10000,
  });
  return { ...result, cwd, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

// The committed file is JSONC, not JSON. Edit the selected option without
// replacing unrelated fields or relying on a second parser implementation.
function replace(content: string, before: string, after: string) {
  expect(content).toContain(before);
  return content.replace(before, after);
}

describe('deployment configuration gate', () => {
  it('bounds retries to dependency or native toolchain installation failures', () => {
    const installer = fileURLToPath(new URL('../scripts/ci-install.sh', import.meta.url));
    const runInstall = (failures: number, nativeFailures = 0) => {
      const directory = mkdtempSync(join(tmpdir(), 'vaultflare-ci-install-'));
      directories.push(directory);
      const count = join(directory, 'attempts');
      const npm = join(directory, 'npm');
      const sleep = join(directory, 'sleep');
      const node = join(directory, 'node');
      const nativeCount = join(directory, 'native-attempts');
      writeFileSync(
        npm,
        `#!/bin/sh
        [ "$*" = "ci --ignore-scripts --include=dev --include=optional --cache .npm-cache --prefer-offline" ] || exit 99
        attempts=$(cat "$NPM_TEST_COUNT" 2>/dev/null || echo 0)
        attempts=$((attempts + 1))
        printf '%s\\n' "$attempts" > "$NPM_TEST_COUNT"
        [ "$attempts" -gt "$NPM_TEST_FAILURES" ]
      `,
      );
      writeFileSync(
        node,
        `#!/bin/sh
        [ "$*" = "scripts/check-toolchain.ts" ] || exit 99
        attempts=$(cat "$NATIVE_TEST_COUNT" 2>/dev/null || echo 0)
        attempts=$((attempts + 1))
        printf '%s\\n' "$attempts" > "$NATIVE_TEST_COUNT"
        [ "$attempts" -gt "$NATIVE_TEST_FAILURES" ]
      `,
      );
      writeFileSync(sleep, '#!/bin/sh\nexit 0\n');
      chmodSync(npm, 0o700);
      chmodSync(sleep, 0o700);
      chmodSync(node, 0o700);
      const result = spawnSync('bash', [installer], {
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          NPM_TEST_COUNT: count,
          NPM_TEST_FAILURES: String(failures),
          NATIVE_TEST_COUNT: nativeCount,
          NATIVE_TEST_FAILURES: String(nativeFailures),
        },
        encoding: 'utf8',
        timeout: 5000,
      });
      return { status: result.status, attempts: Number(readFileSync(count, 'utf8')) };
    };
    expect(runInstall(2)).toEqual({ status: 0, attempts: 3 });
    expect(runInstall(9)).toEqual({ status: 1, attempts: 3 });
    expect(runInstall(0, 1)).toEqual({ status: 0, attempts: 2 });
    expect(runInstall(0, 9)).toEqual({ status: 1, attempts: 3 });
  });

  it('keeps deployment manual and requires a bundled Worker and build policy check', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(manifest.scripts['deploy:production']).toBeUndefined();
    expect(manifest.scripts['build:worker']).toContain('--bundle');
    expect(manifest.scripts['deploy:staging']).toContain('node scripts/check-build.mjs');
  });

  it('checks the worker and binds every frontend file to the tested artifact manifest', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'vaultflare-build-'));
    directories.push(cwd);
    mkdirSync(join(cwd, 'build'));
    mkdirSync(join(cwd, 'dist', 'assets'), { recursive: true });
    writeFileSync(join(cwd, 'dist', 'index.html'), '<html></html>');
    writeFileSync(join(cwd, 'dist', 'sw.js'), 'self.addEventListener("fetch", () => {});');
    writeFileSync(join(cwd, 'dist', 'assets', 'crypto.worker-test.js'), 'worker');
    writeFileSync(
      join(cwd, 'package.json'),
      JSON.stringify({ dependencies: { a: '1.0.0' }, devDependencies: { b: '1.0.0' } }),
    );
    writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
    const script = fileURLToPath(new URL('../scripts/check-build.mjs', import.meta.url));
    const run = (...args: string[]) => {
      const result = spawnSync(process.execPath, [script, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 10000,
      });
      return { ...result, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
    };
    expect(run().output).toContain('Bundled Worker artifact');
    const worker = join(cwd, 'build', 'worker.js');
    writeFileSync(worker, "import external from './external.js';\nexport default external;\n");
    expect(run().output).toContain('static external imports');
    writeFileSync(worker, 'export default {};\n');
    const manifest = 'build/browser-artifacts-1.json';
    expect(run('--write-artifact-manifest', manifest).status).toBe(0);
    expect(run('--verify-artifact-manifests', manifest).status).toBe(0);
    writeFileSync(join(cwd, 'dist', 'index.html'), '<html>changed</html>');
    expect(run('--verify-artifact-manifests', manifest).output).toContain('manifest mismatch');
    writeFileSync(join(cwd, 'dist', 'index.html'), '<html></html>');
    writeFileSync(join(cwd, 'dist', 'extra.txt'), 'unreviewed');
    expect(run('--verify-artifact-manifests', manifest).status).not.toBe(0);
    rmSync(join(cwd, 'dist', 'extra.txt'));
    writeFileSync(worker, 'export default { changed: true };\n');
    expect(run('--verify-artifact-manifests', manifest).status).not.toBe(0);
  });

  it.each(['staging', 'production'])(
    'prepares validated JSONC for %s without secrets',
    (target) => {
      const result = prepare({}, `// JSONC comment\n${source}`, target);
      expect(result.status, result.output).toBe(0);
      const text = readFileSync(join(result.cwd, 'build', `deploy-${target}.json`), 'utf8');
      const deployment = JSON.parse(text);
      const expected = target === 'production' ? productionConfigured : configured;
      expect(deployment.name).toBe(`vaultflare-${target}`);
      expect(deployment.env).toBeUndefined();
      expect(deployment.vars).toEqual({
        APP_ORIGIN: expected.VAULTFLARE_APP_ORIGIN,
        ACCESS_ISSUER: expected.VAULTFLARE_ACCESS_ISSUER,
        ACCESS_AUDIENCE: expected.VAULTFLARE_ACCESS_AUDIENCE,
      });
      expect(deployment.routes).toEqual([
        { pattern: new URL(expected.VAULTFLARE_APP_ORIGIN).hostname, custom_domain: true },
      ]);
      expect(deployment.d1_databases[0].database_id).toBe(expected.VAULTFLARE_D1_DATABASE_ID);
      expect(isAbsolute(deployment.main)).toBe(true);
      expect(isAbsolute(deployment.assets.directory)).toBe(true);
      expect(isAbsolute(deployment.d1_databases[0].migrations_dir)).toBe(true);
      expect(deployment.main).toBe(join(result.cwd, 'build', 'worker.js'));
      expect(deployment.assets.directory).toBe(join(result.cwd, 'dist'));
      expect(deployment.d1_databases[0].migrations_dir).toBe(join(result.cwd, 'migrations'));
      expect(deployment.no_bundle).toBe(true);
      expect(deployment.find_additional_modules).toBe(false);
      expect(deployment.minify).toBe(false);
      expect(text).not.toContain(configured.CLOUDFLARE_API_TOKEN);
      expect(text).not.toContain(configured.CLOUDFLARE_ACCOUNT_ID);
      expect(text).not.toContain(productionConfigured.VAULTFLARE_ACCESS_ALLOWED_EMAIL);
      expect(result.output).not.toContain(productionConfigured.VAULTFLARE_ACCESS_ALLOWED_EMAIL);
      expect(result.output).toContain('No deployment performed.');
    },
  );

  it('rejects malformed JSONC and non-deployment targets', () => {
    expect(prepare({}, '{ broken').output).toContain('Invalid Wrangler JSONC');
    expect(prepare({}, source, 'local').status).not.toBe(0);
  });

  it('refuses a missing build artifact and custom Wrangler build commands', () => {
    expect(prepare({}, source, 'staging', false).output).toContain('built Worker artifact');
    const customBuild = replace(
      source,
      '"main": "worker/index.ts",',
      '"main": "worker/index.ts", "build": { "command": "echo unexpected" },',
    );
    expect(prepare({}, customBuild).output).toContain('Application protection settings');
    const customPattern = source.replaceAll(
      '"migrations_dir": "migrations",',
      '"migrations_dir": "migrations", "migrations_pattern": "migrations/*.sql",',
    );
    expect(prepare({}, customPattern).output).toContain('migrations binding');
  });

  it('rejects partial configuration rather than silently mixing environments', () => {
    const result = prepare({ VAULTFLARE_ACCESS_AUDIENCE: undefined });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('all four environment-scoped');
  });

  it.each([
    'http://vault.example.com',
    'https://vault.example.com/path',
    'https://vault.example.com:8443',
    'https://user@vault.example.com',
    'https://127.0.0.1',
    'https://replace-staging.invalid',
  ])('rejects unsafe or placeholder origin %s', (origin) => {
    const result = prepare({ VAULTFLARE_APP_ORIGIN: origin });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Configure the HTTPS hostname');
  });

  it('rejects placeholder issuer, invalid audience and malformed D1 IDs', () => {
    expect(
      prepare({ VAULTFLARE_ACCESS_ISSUER: 'https://replace.cloudflareaccess.com' }).status,
    ).not.toBe(0);
    expect(
      prepare({ VAULTFLARE_ACCESS_ISSUER: 'https://your-team.cloudflareaccess.com' }).status,
    ).not.toBe(0);
    expect(prepare({ VAULTFLARE_ACCESS_AUDIENCE: '0'.repeat(64) }).status).not.toBe(0);
    expect(prepare({ VAULTFLARE_ACCESS_AUDIENCE: 'REPLACE_WITH_AUDIENCE' }).status).not.toBe(0);
    expect(prepare({ VAULTFLARE_D1_DATABASE_ID: '-'.repeat(36) }).status).not.toBe(0);
    expect(
      prepare({ VAULTFLARE_D1_DATABASE_ID: '00000000-0000-0000-0000-000000000000' }).status,
    ).not.toBe(0);
  });

  it('rejects absent and empty DB bindings', () => {
    const content = source.replaceAll('"d1_databases": [', '"unused_databases": [');
    expect(prepare({}, content).status).not.toBe(0);
    const empty = source.replaceAll(
      '"d1_databases": [',
      '"d1_databases": [], "unused_databases": [',
    );
    expect(prepare({}, empty).status).not.toBe(0);
  });

  it.each([
    ['"workers_dev": false', '"workers_dev": true'],
    ['"preview_urls": false', '"preview_urls": true'],
    ['"run_worker_first": true', '"run_worker_first": false'],
    ['"binding": "ASSETS"', '"binding": "MISSING"'],
  ])('rejects disabled protection %s', (before, after) => {
    const result = prepare({}, replace(source, before, after));
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Application protection settings are required');
  });

  it('rejects missing or placeholder credentials before generating deployment output', () => {
    for (const overrides of [
      { CLOUDFLARE_ACCOUNT_ID: 'REPLACE_WITH_ACCOUNT_ID' },
      { CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32) },
      { CLOUDFLARE_API_TOKEN: 'changeme' },
      { CLOUDFLARE_API_TOKEN: 'REPLACE_WITH_STAGING_CLOUDFLARE_API_TOKEN' },
      { CLOUDFLARE_API_TOKEN: '' },
    ]) {
      const result = prepare(overrides);
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('placeholders cannot deploy');
      expect(() => readFileSync(join(result.cwd, 'build', 'deploy-staging.json'))).toThrow();
    }
  });
});

describe('Cloudflare read-only deployment preflight', () => {
  function preflight(
    overrides: Record<string, unknown> = {},
    denied = false,
    target = 'staging',
    envOverrides: Record<string, string | undefined> = {},
  ) {
    const prepared = prepare(envOverrides, source, target);
    expect(prepared.status, prepared.output).toBe(0);
    const expected = target === 'production' ? productionConfigured : configured;
    const inventory = {
      zones: [{ id: 'zone-id', name: 'example.com', status: 'active' }],
      records: [],
      domains: [],
      database: { name: `vaultflare-${target}` },
      organization: { auth_domain: 'test-team.cloudflareaccess.com' },
      apps: [
        {
          id: 'app-id',
          domain: new URL(expected.VAULTFLARE_APP_ORIGIN).hostname,
          aud: expected.VAULTFLARE_ACCESS_AUDIENCE,
          type: 'self_hosted',
          allowed_idps: ['email-pin'],
        },
      ],
      policies: [{ decision: 'allow', include: [{ email: { email: 'owner@example.com' } }] }],
      ...overrides,
    };
    const mock = join(prepared.cwd, 'cloudflare-mock.mjs');
    writeFileSync(
      mock,
      `
      const inventory = ${JSON.stringify(inventory)};
      globalThis.fetch = async (url, options) => {
        if (options?.method && options.method !== 'GET') throw new Error('Mutation forbidden');
        const path = new URL(url).pathname;
        const key = path.endsWith('/dns_records') ? 'records'
          : path.endsWith('/domains') ? 'domains'
          : path.includes('/d1/database/') ? 'database'
          : path.endsWith('/organizations') ? 'organization'
          : path.endsWith('/policies') ? 'policies'
          : path.endsWith('/apps') ? 'apps'
          : path.endsWith('/zones') ? 'zones'
          : null;
        if (!key) throw new Error('Unexpected endpoint');
        if (inventory.badJson) return new Response('invalid ' + inventory.badJson);
        return new Response(JSON.stringify({ success: true, result: inventory[key] }), {
          status: ${denied ? 403 : 200}, headers: { 'Content-Type': 'application/json' }
        });
      };
    `,
    );
    const script = fileURLToPath(new URL('../scripts/check-cloudflare.mjs', import.meta.url));
    const result = spawnSync(process.execPath, ['--import', mock, script, target], {
      cwd: prepared.cwd,
      env: deploymentEnv(target, envOverrides),
      encoding: 'utf8',
      timeout: 10000,
    });
    return { ...result, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
  }

  it('verifies the intended resources without any mutation', () => {
    const result = preflight();
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('No deployment or DNS mutation performed');
  });

  it('refuses DNS replacement and another Worker hostname', () => {
    expect(
      preflight({ records: [{ type: 'A', name: 'vault.staging.example.com' }] }).output,
    ).toContain('refusing unattended replacement');
    expect(
      preflight({ domains: [{ hostname: 'vault.staging.example.com', service: 'other' }] }).output,
    ).toContain('refusing to replace it');
  });

  it('allows a repeat deployment to its own existing Worker domain', () => {
    const result = preflight({
      records: [{ type: 'AAAA', name: 'vault.staging.example.com' }],
      domains: [{ hostname: 'vault.staging.example.com', service: 'vaultflare-staging' }],
    });
    expect(result.status, result.output).toBe(0);
  });

  it('refuses overlapping path and wildcard Access applications', () => {
    const expected = {
      id: 'app-id',
      domain: 'vault.staging.example.com',
      aud: configured.VAULTFLARE_ACCESS_AUDIENCE,
      type: 'self_hosted',
      allowed_idps: ['email-pin'],
    };
    for (const overlap of [
      { domain: 'vault.staging.example.com/api/*' },
      { domain: '*.staging.example.com' },
      { destinations: [{ type: 'public', uri: 'vault.staging.example.com/private/*' }] },
    ]) {
      const result = preflight({ apps: [expected, { id: 'overlap-id', ...overlap }] });
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('Another Access application overlaps');
    }
  });

  it('requires a private, exact production owner value before any Cloudflare request', () => {
    const owner = productionConfigured.VAULTFLARE_ACCESS_ALLOWED_EMAIL;
    const passed = preflight({}, false, 'production');
    expect(passed.status, passed.output).toBe(0);
    expect(passed.output).not.toContain(owner);
    const malformed = preflight({ badJson: owner }, false, 'production');
    expect(malformed.output).toContain('invalid read-only preflight response');
    expect(malformed.output).not.toContain(owner);
    for (const email of [undefined, '', '*@example.com', 'two@example.com,other@example.com']) {
      const result = preflight({}, true, 'production', { VAULTFLARE_ACCESS_ALLOWED_EMAIL: email });
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('Configure one exact production');
      expect(result.output).not.toContain('HTTP 403');
      if (email) expect(result.output).not.toContain(email);
    }
  });

  it('rejects other or broad production principals and alternate or restrictive policies', () => {
    const owner = { email: { email: productionConfigured.VAULTFLARE_ACCESS_ALLOWED_EMAIL } };
    const other = { email: { email: 'other@example.com' } };
    const allowed = { decision: 'allow', include: [owner] };
    const cases = [
      [{ decision: 'allow', include: [other] }],
      [{ decision: 'allow', include: [owner, other] }],
      [{ decision: 'allow', include: [{ everyone: {} }] }],
      [{ decision: 'allow', include: [{ email_domain: { domain: 'example.com' } }] }],
      [{ decision: 'allow', include: [{ ...owner, everyone: {} }] }],
      [allowed, { decision: 'allow', include: [other] }],
      [allowed, allowed],
      [allowed, { decision: 'bypass', include: [owner] }],
      [{ ...allowed, require: [{ everyone: {} }] }],
      [{ ...allowed, exclude: [owner] }],
    ];
    for (const policies of cases) {
      const result = preflight({ policies }, false, 'production');
      expect(result.status).not.toBe(0);
      expect(result.output).not.toContain(productionConfigured.VAULTFLARE_ACCESS_ALLOWED_EMAIL);
    }
    const staging = preflight({ policies: [{ decision: 'allow', include: [owner, other] }] });
    expect(staging.status, staging.output).toBe(0);
  });

  it('keeps production resources and its explicit identity provider separate', () => {
    expect(
      preflight({ database: { name: 'vaultflare-staging' } }, false, 'production').output,
    ).toContain('D1 database name or account');
    const app = {
      id: 'app-id',
      domain: 'vault.production.example.com',
      aud: productionConfigured.VAULTFLARE_ACCESS_AUDIENCE,
      type: 'self_hosted',
      allowed_idps: [],
    };
    expect(preflight({ apps: [app] }, false, 'production').output).toContain(
      'no explicit login provider',
    );
    expect(
      preflight(
        { apps: [{ ...app, aud: configured.VAULTFLARE_ACCESS_AUDIENCE, allowed_idps: ['pin'] }] },
        false,
        'production',
      ).status,
    ).not.toBe(0);
  });

  it('fails closed on wrong databases, missing Access, bypass policies and unreadable inventory', () => {
    for (const overrides of [
      { database: { name: 'another-database' } },
      { apps: [] },
      { organization: { auth_domain: 'another-team.cloudflareaccess.com' } },
      { policies: [{ decision: 'bypass', include: [{ everyone: {} }] }] },
      { policies: [{ decision: 'allow', include: [{ everyone: {} }] }] },
    ])
      expect(preflight(overrides).status).not.toBe(0);
    expect(preflight({}, true).output).toContain('HTTP 403');
  });
});
