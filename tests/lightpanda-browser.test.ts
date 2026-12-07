import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  installLightpandaBrowser,
  launchLightpandaBrowser,
  LIGHTPANDA_ARCHIVE,
  LIGHTPANDA_RELEASE,
  lightpandaReadyEndpoint,
  startLightpandaBrowserProcess,
} from '../scripts/lightpanda-browser.ts';
import {
  assertSafeRuntimeParents,
  assertSupportedPlatform,
  browserMode,
  downloadVerifiedArchive,
  createSafeRuntimeDirectory,
  installPinnedArchive,
  verifyArchive,
  withBrowser,
  withRustBrowser,
} from '../scripts/rust-browser.ts';
import type * as RustBrowser from '../scripts/rust-browser.ts';

const label = 'Lightpanda browser';
const releaseUrl = 'https://release.example.test/lightpanda';
const directories: string[] = [];

async function temporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'vaultflare-lightpanda-test-'));
  directories.push(directory);
  return directory;
}

function integrityOf(bytes: string) {
  return {
    size: Buffer.byteLength(bytes),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function readyLine(address: string) {
  return `$time=1720000000000 $scope=note $level=note $msg="server running" address=${address} extra=synthetic`;
}

type FakeMode = 'ready' | 'bad-ready' | 'exit' | 'hang';
type FakeRecord = { pid: number; executable: string };
type BrowserServer = { endpoint: string; close: () => Promise<void> };

// This process never opens a socket. It records the spawn contract and emits
// the upstream logfmt readiness line on stderr, split across two writes. Real
// timers are necessary because Vitest's fake clock cannot control a child.
async function fakeBrowser(directory: string, mode: FakeMode) {
  const executable = join(directory, 'fake-lightpanda.mjs');
  const good = readyLine('127.0.0.1:45678');
  const bad = readyLine('0.0.0.0:45678');
  const noise = '$time=1720000000000 $scope=note $level=note $msg="loading" address=0.0.0.0:9999';
  const script = `#!${process.execPath}
import { writeFileSync } from 'node:fs';
const dir = ${JSON.stringify(directory)};
const mode = ${JSON.stringify(mode)};
process.on('SIGTERM', () => {
  writeFileSync(dir + '/stopped', 'SIGTERM');
  process.exit(0);
});
writeFileSync(dir + '/record.json', JSON.stringify({ pid: process.pid, executable: process.argv[1] }));
writeFileSync(dir + '/args.json', JSON.stringify(process.argv.slice(2)));
writeFileSync(dir + '/env.json', JSON.stringify(process.env));
writeFileSync(dir + '/cwd', process.cwd());
if (mode === 'exit') process.exit(19);
process.stderr.write(${JSON.stringify(noise)} + '\\n');
if (mode !== 'hang') {
  const line = mode === 'bad-ready' ? ${JSON.stringify(bad)} : ${JSON.stringify(good)};
  const split = line.indexOf('server running') + 6;
  process.stderr.write(line.slice(0, split));
  setTimeout(() => process.stderr.write(line.slice(split) + '\\n'), 10);
}
setInterval(() => {}, 1000);
`;
  await writeFile(executable, script, { mode: 0o700 });
  await chmod(executable, 0o700);
  return executable;
}

async function waitForFile(path: string, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (Date.now() >= deadline)
        throw new Error(`Timed out waiting for ${path}`, { cause: error });
      await delay(25);
    }
  }
}

async function fakeRecord(directory: string): Promise<FakeRecord> {
  return JSON.parse(await waitForFile(join(directory, 'record.json'))) as FakeRecord;
}

async function waitForProcessExit(pid: number) {
  const deadline = Date.now() + 8_000;
  for (;;) {
    try {
      process.kill(pid, 0);
      // An orphaned process can remain a zombie briefly after a supervisor exits.
      if (process.platform === 'linux') {
        const status = await readFile(`/proc/${pid}/stat`, 'utf8');
        if (status.match(/\)\s+(\S)/)?.[1] === 'Z') return;
      }
    } catch (error) {
      if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
      throw error;
    }
    if (Date.now() >= deadline) throw new Error(`Process ${pid} did not exit`);
    await delay(25);
  }
}

// A failing implementation must not leave a fake server behind. On Linux check
// its command line before a last-resort kill so a reused PID is not targeted.
async function forceStopFake(directory: string) {
  try {
    const record = JSON.parse(await readFile(join(directory, 'record.json'), 'utf8')) as FakeRecord;
    if (!Number.isSafeInteger(record.pid) || record.pid <= 1) return;
    if (process.platform === 'linux') {
      const command = await readFile(`/proc/${record.pid}/cmdline`, 'utf8');
      if (!command.split('\0').includes(record.executable)) return;
    }
    process.kill(record.pid, 'SIGKILL');
  } catch (error) {
    if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

// Deadlines and polling observe real subprocess I/O and signals; fake timers
// cannot control those OS events or reliably clean up a failed child process.
async function withDeadline<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  const abort = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(milliseconds, undefined, { signal: abort.signal }).then(() => {
        throw new Error('Timed out waiting for supervisor exit');
      }),
    ]);
  } finally {
    abort.abort();
  }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0).reverse()) {
    await forceStopFake(directory);
    await rm(directory, { recursive: true, force: true });
  }
});

describe('shared browser runtime directory', () => {
  it('requires trusted real parents and a sticky bit on shared writable /tmp', () => {
    const root = {
      uid: 0,
      mode: 0o755,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    };
    const temporary = { ...root, mode: 0o1777 };
    expect(() => assertSafeRuntimeParents(root, temporary, 1000)).not.toThrow();
    expect(() =>
      assertSafeRuntimeParents(root, { ...temporary, uid: 1000, mode: 0o700 }, 1000),
    ).not.toThrow();

    expect(() => assertSafeRuntimeParents({ ...root, uid: 1001 }, temporary, 1000)).toThrow(
      /runtime root/i,
    );
    expect(() => assertSafeRuntimeParents({ ...root, mode: 0o1777 }, temporary, 1000)).toThrow(
      /runtime root/i,
    );
    expect(() =>
      assertSafeRuntimeParents({ ...root, isSymbolicLink: () => true }, temporary, 1000),
    ).toThrow(/runtime root/i);
    expect(() => assertSafeRuntimeParents(root, { ...temporary, uid: 1001 }, 1000)).toThrow(
      /temporary parent/i,
    );
    expect(() => assertSafeRuntimeParents(root, { ...temporary, mode: 0o777 }, 1000)).toThrow(
      /temporary parent/i,
    );
    expect(() => assertSafeRuntimeParents(root, { ...temporary, mode: 0o770 }, 1000)).toThrow(
      /temporary parent/i,
    );
    expect(() =>
      assertSafeRuntimeParents(root, { ...temporary, isSymbolicLink: () => true }, 1000),
    ).toThrow(/temporary parent/i);
    expect(() =>
      assertSafeRuntimeParents(root, { ...temporary, isDirectory: () => false }, 1000),
    ).toThrow(/temporary parent/i);
  });

  it.skipIf(process.platform !== 'linux')(
    'ignores a shared writable TMPDIR for both browser engines',
    async () => {
      const unsafeParent = await temporaryDirectory();
      await chmod(unsafeParent, 0o777);
      vi.stubEnv('TMPDIR', unsafeParent);
      for (const engine of ['rust', 'lightpanda'] as const) {
        const directory = await createSafeRuntimeDirectory(engine);
        directories.push(directory);
        expect(dirname(directory)).toBe('/tmp');
        const info = await stat(directory);
        expect(info.isDirectory()).toBe(true);
        expect(info.uid).toBe(process.getuid?.());
        expect(info.mode & 0o777).toBe(0o700);
      }
    },
  );
});

describe('Lightpanda selection, fixture and provenance', () => {
  it('selects Lightpanda explicitly without changing Chromium or Rust selection', () => {
    expect(browserMode(undefined)).toBe('chromium');
    expect(browserMode('')).toBe('chromium');
    expect(browserMode('chromium')).toBe('chromium');
    expect(browserMode('rust')).toBe('rust');
    expect(browserMode('lightpanda')).toBe('lightpanda');
    expect(() => browserMode('Lightpanda')).toThrow(/unknown VAULTFLARE_BROWSER/i);
    expect(() => browserMode('typo')).toThrow(/unknown VAULTFLARE_BROWSER/i);
  });

  it('keeps the full browser suite available alongside the fast engine commands', async () => {
    const manifest = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    ) as {
      scripts: Record<string, string>;
    };
    const config = await readFile(new URL('../playwright.config.ts', import.meta.url), 'utf8');
    const fixture = await readFile(new URL('./browser/fixture.ts', import.meta.url), 'utf8');
    const spec = await readFile(new URL('./browser/vault.spec.ts', import.meta.url), 'utf8');
    expect(manifest.scripts['test:browser']).toBe('playwright test');
    expect(manifest.scripts['browser:rust:install']).toBe('node scripts/install-rust-browser.ts');
    expect(manifest.scripts['test:browser:rust']).toBe(
      'npm run browser:rust:install && VAULTFLARE_BROWSER=rust playwright test --config=playwright.fast.config.ts',
    );
    expect(manifest.scripts['test:browser:rust:full']).toBe(
      'npm run browser:rust:install && VAULTFLARE_BROWSER=rust playwright test',
    );
    expect(manifest.scripts['browser:lightpanda:install']).toBe(
      'node scripts/lightpanda-install.ts',
    );
    expect(manifest.scripts['test:browser:lightpanda']).toBe(
      'npm run browser:lightpanda:install && VAULTFLARE_BROWSER=lightpanda playwright test --config=playwright.fast.config.ts',
    );
    expect(manifest.scripts['test:browser:lightpanda:full']).toBe(
      'npm run browser:lightpanda:install && VAULTFLARE_BROWSER=lightpanda playwright test',
    );
    expect(config).toContain("testDir: './tests/browser'");
    expect(config).toContain('timeout: ci ? 180000 : 60000');
    expect(config).toContain('expect: { timeout: ci ? 30000 : 5000 }');
    expect(config).toContain("name: 'desktop-chromium'");
    expect(config).toContain("name: 'mobile-chromium'");
    expect(fixture).toContain('browserMode');
    expect(fixture).toContain('lightpanda');
    expect(fixture).toContain('launchLightpandaBrowser');
    expect(fixture).toContain('chromium.connectOverCDP');
    expect(fixture).toMatch(/scope:\s*['"]worker['"]/);
    expect(spec).toMatch(/from\s+['"]\.\/fixture['"]/);
  });

  it('pins the published executable, length and SHA-256', () => {
    expect(LIGHTPANDA_RELEASE).toEqual({
      version: '1.0.4',
      url: 'https://github.com/lightpanda-io/browser/releases/download/1.0.4/lightpanda-x86_64-linux',
      sha256: '7d22651129901203abdb95c64f49069c49e88f5211f4d8c4c6828c123c4adab4',
      size: 77_649_224,
    });
    expect(LIGHTPANDA_ARCHIVE).toContain(join('.cache', 'lightpanda-browser', '1.0.4'));
    expect(basename(LIGHTPANDA_ARCHIVE)).toBe('lightpanda-x86_64-linux');
    expect(() => assertSupportedPlatform('linux', 'x64', label)).not.toThrow();
    expect(() => assertSupportedPlatform('linux', 'arm64', label)).toThrow(/Linux x86_64/i);
    expect(() => assertSupportedPlatform('darwin', 'x64', label)).toThrow(/Linux x86_64/i);
    expect(installLightpandaBrowser).toBeTypeOf('function');
    expect(launchLightpandaBrowser).toBeTypeOf('function');
  });

  it('passes the pinned release to the shared installer without making a network request', async () => {
    const install = vi.fn<typeof installPinnedArchive>(async () => '/synthetic/asset');
    // A fresh import lets Vitest replace the installer after the static imports
    // used by the other tests have already been evaluated.
    vi.resetModules();
    vi.doMock('../scripts/rust-browser.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof RustBrowser>();
      return { ...actual, assertSupportedPlatform: vi.fn(), installPinnedArchive: install };
    });
    try {
      const browser = await import('../scripts/lightpanda-browser.ts');
      await expect(browser.installLightpandaBrowser()).resolves.toBe('/synthetic/asset');
      expect(install).toHaveBeenCalledOnce();
      const args = install.mock.calls[0];
      expect(args[0]).toBe(LIGHTPANDA_RELEASE.url);
      expect(args[1]).toBe(LIGHTPANDA_ARCHIVE);
      expect(args[2]).toEqual(LIGHTPANDA_RELEASE);
      expect(args[5]).toBe(label);
    } finally {
      vi.doUnmock('../scripts/rust-browser.ts');
      vi.resetModules();
    }
  });
});

describe('Lightpanda logfmt readiness', () => {
  it.each([1, 45678, 65535])('returns the loopback WebSocket endpoint for port %i', (port) => {
    expect(lightpandaReadyEndpoint(readyLine(`127.0.0.1:${port}`))).toBe(`ws://127.0.0.1:${port}/`);
  });

  it.each([
    '',
    'ordinary application output',
    '$time=1720000000000 $scope=note $level=note $msg="loading" address=0.0.0.0:80',
    '$time=1720000000000 $scope=note $level=note $msg="server stopped" address=127.0.0.1:80',
    '$time=1720000000000 $scope=debug $level=debug $msg="server running" address=127.0.0.1:80',
  ])('ignores an unrelated log line: %s', (line) => {
    expect(lightpandaReadyEndpoint(line)).toBeUndefined();
  });

  it.each([
    '127.0.0.1:0',
    '127.0.0.1:65536',
    '127.0.0.1:999999',
    '127.0.0.1:-1',
    '127.0.0.1:not-a-port',
    '127.0.0.1',
    '127.0.0.1:80/path',
    '0.0.0.0:45678',
    '127.0.0.2:45678',
    'localhost:45678',
    '[::1]:45678',
    '192.0.2.10:45678',
    '',
  ])('rejects a matching readiness log with unsafe address %s', (address) => {
    expect(() => lightpandaReadyEndpoint(readyLine(address))).toThrow();
  });
});

describe('Lightpanda verified synthetic downloads', () => {
  it('verifies both cached size and digest and avoids fetching a valid cache hit', async () => {
    const anchor = await temporaryDirectory();
    const cache = join(anchor, 'cache');
    const destination = join(cache, 'asset');
    await mkdir(cache, { mode: 0o700 });
    await writeFile(destination, 'trusted', { mode: 0o600 });
    await expect(
      verifyArchive(destination, integrityOf('trusted'), label),
    ).resolves.toBeUndefined();
    await expect(verifyArchive(destination, integrityOf('short'), label)).rejects.toThrow(/size/i);
    await expect(verifyArchive(destination, integrityOf('altered'), label)).rejects.toThrow(
      /SHA-256/i,
    );
    const request = vi.fn(async () => new Response('unexpected'));
    await expect(
      installPinnedArchive(releaseUrl, destination, integrityOf('trusted'), anchor, request, label),
    ).resolves.toBe(destination);
    expect(request).not.toHaveBeenCalled();
    expect(await readFile(destination, 'utf8')).toBe('trusted');
  });

  it.each(['short', 'altered'])(
    'replaces a cache with a size or digest mismatch: %s',
    async (bytes) => {
      const anchor = await temporaryDirectory();
      const cache = join(anchor, 'cache');
      const destination = join(cache, 'asset');
      await mkdir(cache, { mode: 0o700 });
      await writeFile(destination, bytes, { mode: 0o600 });
      const request = vi.fn<typeof fetch>(async () => new Response('trusted'));
      await expect(
        installPinnedArchive(
          releaseUrl,
          destination,
          integrityOf('trusted'),
          anchor,
          request,
          label,
        ),
      ).resolves.toBe(destination);
      expect(request).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledWith(
        releaseUrl,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(await readFile(destination, 'utf8')).toBe('trusted');
      expect(await readdir(cache)).toEqual(['asset']);
    },
  );

  it('downloads a missing asset and preserves a corrupt cache if replacement fails', async () => {
    const anchor = await temporaryDirectory();
    const destination = join(anchor, 'cache', 'asset');
    const good = vi.fn(async () => new Response('trusted'));
    await expect(
      installPinnedArchive(releaseUrl, destination, integrityOf('trusted'), anchor, good, label),
    ).resolves.toBe(destination);
    expect(good).toHaveBeenCalledOnce();
    expect(await readFile(destination, 'utf8')).toBe('trusted');
    await writeFile(destination, 'altered');
    const bad = vi.fn(async () => new Response('wrong!!'));
    await expect(
      installPinnedArchive(releaseUrl, destination, integrityOf('trusted'), anchor, bad, label),
    ).rejects.toThrow(/Lightpanda browser.*verification/i);
    expect(await readFile(destination, 'utf8')).toBe('altered');
    expect(await readdir(dirname(destination))).toEqual(['asset']);
  });

  it('never publishes short, wrong-digest, oversized or unsuccessful responses', async () => {
    const anchor = await temporaryDirectory();
    const cache = join(anchor, 'cache');
    const destination = join(cache, 'asset');
    await mkdir(cache, { mode: 0o700 });
    await writeFile(destination, 'trusted', { mode: 0o600 });
    const failures = [
      { response: () => new Response('short'), error: /verification/i },
      { response: () => new Response('altered'), error: /verification/i },
      { response: () => new Response('trusted and too long'), error: /exceeds/i },
      { response: () => new Response(null, { status: 503 }), error: /HTTP 503/i },
    ];
    for (const { response, error } of failures) {
      await expect(
        downloadVerifiedArchive(
          releaseUrl,
          destination,
          integrityOf('trusted'),
          async () => response(),
          anchor,
          label,
        ),
      ).rejects.toThrow(error);
      expect(await readFile(destination, 'utf8')).toBe('trusted');
      expect(await readdir(cache)).toEqual(['asset']);
    }
  });

  it('stops reading and cancels a streamed response immediately after exceeding the pin', async () => {
    const anchor = await temporaryDirectory();
    const cache = join(anchor, 'cache');
    const destination = join(cache, 'asset');
    await mkdir(cache, { mode: 0o700 });
    await writeFile(destination, 'trusted', { mode: 0o600 });
    let reads = 0;
    let cancelled = false;
    const request = async () =>
      ({
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            async read() {
              reads += 1;
              if (reads === 1) return { done: false, value: Buffer.from('trus') };
              if (reads === 2) return { done: false, value: Buffer.from('ted!') };
              throw new Error('read beyond the pinned limit');
            },
            async cancel() {
              cancelled = true;
            },
          }),
        },
      }) as unknown as Response;
    await expect(
      installPinnedArchive(releaseUrl, destination, integrityOf('another'), anchor, request, label),
    ).rejects.toThrow(/exceeds/i);
    expect(reads).toBe(2);
    expect(cancelled).toBe(true);
    expect(await readFile(destination, 'utf8')).toBe('trusted');
    expect(await readdir(cache)).toEqual(['asset']);
  });

  it('rejects symlinked anchors, parents and assets, as well as escaping or writable paths', async () => {
    const anchor = await temporaryDirectory();
    const outside = await temporaryDirectory();
    const cache = join(anchor, 'cache');
    const external = join(outside, 'asset');
    await writeFile(external, 'outside', { mode: 0o600 });
    const request = vi.fn(async () => new Response('trusted'));
    const install = (root: string, destination: string) =>
      installPinnedArchive(releaseUrl, destination, integrityOf('trusted'), root, request, label);

    const rootLink = join(anchor, 'root-link');
    await symlink(outside, rootLink);
    await expect(install(rootLink, join(rootLink, 'asset'))).rejects.toThrow(/unsafe/i);
    await symlink(outside, cache);
    await expect(install(anchor, join(cache, 'asset'))).rejects.toThrow(/unsafe/i);
    await rm(cache);
    await mkdir(cache, { mode: 0o700 });
    const destination = join(cache, 'asset');
    await symlink(external, destination);
    await expect(install(anchor, destination)).rejects.toThrow(/unsafe/i);
    await rm(destination);
    await chmod(cache, 0o777);
    await expect(install(anchor, destination)).rejects.toThrow(/unsafe/i);
    await chmod(cache, 0o700);
    await expect(install(anchor, external)).rejects.toThrow(/escape/i);
    expect(request).not.toHaveBeenCalled();
    expect(await readFile(external, 'utf8')).toBe('outside');
    expect(await readdir(outside)).toEqual(['asset']);
  });

  it('revalidates cache parents after a request, before publishing or cleaning through them', async () => {
    const anchor = await temporaryDirectory();
    const outside = await temporaryDirectory();
    const cache = join(anchor, 'cache');
    const destination = join(cache, 'asset');
    await writeFile(join(outside, 'sentinel'), 'untouched');
    const request = async () => {
      await rm(cache, { recursive: true });
      await symlink(outside, cache);
      return new Response('trusted');
    };
    await expect(
      installPinnedArchive(releaseUrl, destination, integrityOf('trusted'), anchor, request, label),
    ).rejects.toThrow(/unsafe/i);
    expect(await readdir(outside)).toEqual(['sentinel']);
    expect(await readFile(join(outside, 'sentinel'), 'utf8')).toBe('untouched');
  });
});

describe('Lightpanda process lifecycle', () => {
  it('uses a private ephemeral loopback server, scrubs secrets and cleans up idempotently', async () => {
    const directory = await temporaryDirectory();
    const executable = await fakeBrowser(directory, 'ready');
    for (const name of [
      'CLOUDFLARE_API_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'GITHUB_TOKEN',
      'TEST_PRIVATE_KEY',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
      'no_proxy',
    ]) {
      vi.stubEnv(name, 'synthetic-secret-or-proxy');
    }
    vi.stubEnv('LIGHTPANDA_DISABLE_TELEMETRY', '0');
    vi.stubEnv('LIGHTPANDA_DISABLE_CORE_DUMP', '0');
    const signals = ['exit', 'SIGINT', 'SIGTERM'] as const;
    const listeners = signals.map((signal) => process.listenerCount(signal));
    const server = await startLightpandaBrowserProcess(executable, directory, 8_000);
    try {
      expect(server.endpoint).toBe('ws://127.0.0.1:45678/');
      expect(JSON.parse(await readFile(join(directory, 'args.json'), 'utf8'))).toEqual([
        'serve',
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--log-format',
        'logfmt',
        '--load-resources',
        'worker',
        '--load-resources',
        'stylesheet',
        '--load-resources',
        'iframe',
        '--load-resources',
        'image',
        '--load-resources',
        'beacon',
      ]);
      const env = JSON.parse(await readFile(join(directory, 'env.json'), 'utf8')) as Record<
        string,
        string
      >;
      expect(env).toMatchObject({
        HOME: directory,
        TMPDIR: directory,
        LIGHTPANDA_DISABLE_TELEMETRY: '1',
        LIGHTPANDA_DISABLE_CORE_DUMP: '1',
      });
      for (const name of [
        'CLOUDFLARE_API_TOKEN',
        'AWS_SECRET_ACCESS_KEY',
        'GITHUB_TOKEN',
        'TEST_PRIVATE_KEY',
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
        'NO_PROXY',
        'http_proxy',
        'https_proxy',
        'all_proxy',
        'no_proxy',
      ]) {
        expect(env).not.toHaveProperty(name);
      }
    } finally {
      await server.close();
      await server.close();
    }
    expect(await waitForFile(join(directory, 'stopped'))).toBe('SIGTERM');
    await waitForProcessExit((await fakeRecord(directory)).pid);
    expect(signals.map((signal) => process.listenerCount(signal))).toEqual(listeners);
  });

  it.each([
    { mode: 'bad-ready', error: /invalid|address|loopback/i, graceful: true },
    { mode: 'exit', error: /exit/i, graceful: false },
    { mode: 'hang', error: /timed out|timeout/i, graceful: true },
  ] as const)('cleans up after $mode during startup', async ({ mode, error, graceful }) => {
    const directory = await temporaryDirectory();
    const executable = await fakeBrowser(directory, mode);
    const unexpected: { server?: BrowserServer } = {};
    try {
      const start = startLightpandaBrowserProcess(
        executable,
        directory,
        mode === 'hang' ? 1_500 : 8_000,
      ).then((server) => {
        unexpected.server = server;
        return server;
      });
      await expect(start).rejects.toThrow(error);
      const record = await fakeRecord(directory);
      if (graceful) expect(await waitForFile(join(directory, 'stopped'))).toBe('SIGTERM');
      await waitForProcessExit(record.pid);
    } finally {
      await unexpected.server?.close();
    }
  });

  it('reports a missing executable rather than waiting for readiness', async () => {
    const directory = await temporaryDirectory();
    await expect(
      startLightpandaBrowserProcess(join(directory, 'missing'), directory, 8_000),
    ).rejects.toThrow(/failed to start|ENOENT|spawn/i);
  });

  it('launches a verified private copy and removes it on close, using only synthetic bytes', async () => {
    const fixtureDirectory = await temporaryDirectory();
    const executable = await fakeBrowser(fixtureDirectory, 'ready');
    const unsafeParent = await temporaryDirectory();
    await chmod(unsafeParent, 0o777);
    vi.stubEnv('TMPDIR', unsafeParent);
    const copies: { source: string; destination: string }[] = [];
    const validate = vi.fn(async () => {});
    const verify = vi.fn(async () => {});
    let privateDirectory: string | undefined;
    // Reload the module so its filesystem and shared-helper seams can be
    // replaced with a synthetic asset without touching the real cache.
    vi.resetModules();
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof FsPromises>();
      return {
        ...actual,
        mkdtemp: async (prefix: string) => {
          const directory = await actual.mkdtemp(prefix);
          privateDirectory = directory;
          directories.push(directory);
          return directory;
        },
        copyFile: async (source: string, destination: string, flags?: number) => {
          copies.push({ source, destination });
          await actual.copyFile(executable, destination, flags);
        },
      };
    });
    vi.doMock('../scripts/rust-browser.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof RustBrowser>();
      return { ...actual, validateCachePath: validate, verifyArchive: verify };
    });
    let server: BrowserServer | undefined;
    try {
      const browser = await import('../scripts/lightpanda-browser.ts');
      server = await browser.launchLightpandaBrowser();
      expect(server.endpoint).toBe('ws://127.0.0.1:45678/');
      expect(copies).toHaveLength(1);
      expect(copies[0].source).toBe(LIGHTPANDA_ARCHIVE);
      if (!privateDirectory) throw new Error('Expected a private browser directory');
      expect(dirname(privateDirectory)).toBe('/tmp');
      expect(dirname(copies[0].destination)).toBe(privateDirectory);
      expect(await readFile(join(fixtureDirectory, 'cwd'), 'utf8')).toBe(privateDirectory);
      expect((await stat(copies[0].destination)).mode & 0o777).toBe(0o700);
      expect(validate).toHaveBeenCalled();
      expect(verify).toHaveBeenCalledWith(copies[0].destination, LIGHTPANDA_RELEASE, label);
      await server.close();
      await server.close();
      await expect(stat(privateDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
      await waitForProcessExit((await fakeRecord(fixtureDirectory)).pid);
    } finally {
      await server?.close();
      vi.doUnmock('../scripts/rust-browser.ts');
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'closes multiple browser resources before forwarding %s',
    async (signal) => {
      const first = await temporaryDirectory();
      const second = await temporaryDirectory();
      const firstExecutable = await fakeBrowser(first, 'ready');
      const secondExecutable = await fakeBrowser(second, 'ready');
      const script = join(first, 'supervisor.mjs');
      await writeFile(
        script,
        `import { writeFileSync } from 'node:fs';
import { startLightpandaBrowserProcess } from ${JSON.stringify(new URL('../scripts/lightpanda-browser.ts', import.meta.url).href)};
await startLightpandaBrowserProcess(${JSON.stringify(firstExecutable)}, ${JSON.stringify(first)}, 8000);
await startLightpandaBrowserProcess(${JSON.stringify(secondExecutable)}, ${JSON.stringify(second)}, 8000);
writeFileSync(${JSON.stringify(join(first, 'supervisor-ready'))}, 'ready');
setInterval(() => {}, 1000);
`,
      );
      const owner: ChildProcess = spawn(process.execPath, [script], { stdio: 'ignore' });
      const exited = once(owner, 'exit');
      try {
        await waitForFile(join(first, 'supervisor-ready'), 12_000);
        const firstPid = (await fakeRecord(first)).pid;
        const secondPid = (await fakeRecord(second)).pid;
        expect(owner.kill(signal)).toBe(true);
        expect(await withDeadline(exited, 12_000)).toEqual([null, signal]);
        expect(await waitForFile(join(first, 'stopped'))).toBe('SIGTERM');
        expect(await waitForFile(join(second, 'stopped'))).toBe('SIGTERM');
        await Promise.all([waitForProcessExit(firstPid), waitForProcessExit(secondPid)]);
      } finally {
        if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
        await withDeadline(exited, 5_000).catch(() => {});
        await forceStopFake(first);
        await forceStopFake(second);
      }
    },
  );
});

describe('shared browser fixture cleanup', () => {
  it('keeps the old wrapper alias and closes both resources on success and failures', async () => {
    expect(withBrowser).toBe(withRustBrowser);
    const events: string[] = [];
    const server = {
      endpoint: 'ws://127.0.0.1:45678/',
      close: async () => {
        events.push('server');
      },
    };
    const browser = {
      close: async () => {
        events.push('browser');
      },
    };
    const launch = async () => server;
    const connect = async (endpoint: string) => {
      expect(endpoint).toBe(server.endpoint);
      return browser;
    };
    await withBrowser(launch, connect, async () => {
      events.push('use');
    });
    expect(events.splice(0)).toEqual(['use', 'browser', 'server']);
    await expect(
      withBrowser(launch, connect, async () => {
        throw new Error('use failed');
      }),
    ).rejects.toThrow('use failed');
    expect(events.splice(0)).toEqual(['browser', 'server']);
    await expect(
      withBrowser(
        launch,
        async () => {
          throw new Error('connect failed');
        },
        async () => {},
      ),
    ).rejects.toThrow('connect failed');
    expect(events.splice(0)).toEqual(['server']);
    await expect(
      withBrowser(
        launch,
        async () => ({
          close: async () => {
            throw new Error('close failed');
          },
        }),
        async () => {},
      ),
    ).rejects.toThrow('close failed');
    expect(events.splice(0)).toEqual(['server']);
    // This exercises the wrapper's real deadline; node:timers/promises is not
    // advanced by Vitest fake timers. Abort the long close timer afterward.
    const abort = new AbortController();
    try {
      await expect(
        withBrowser(
          launch,
          async () => ({ close: () => delay(60_000, undefined, { signal: abort.signal }) }),
          async () => {},
          25,
          label,
        ),
      ).rejects.toThrow(/timed out/i);
      expect(events.splice(0)).toEqual(['server']);
    } finally {
      abort.abort();
    }
  });
});
