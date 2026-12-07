import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  assertSupportedPlatform,
  browserMode,
  downloadVerifiedArchive,
  readyEndpoint,
  RUST_BROWSER_ARCHIVE,
  RUST_BROWSER_RELEASE,
  startRustBrowserProcess,
  verifyArchive,
  withRustBrowser,
} from '../scripts/rust-browser.ts';

const directories: string[] = [];
async function temporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'vaultflare-rust-regression-'));
  directories.push(directory);
  return directory;
}

const integrityOf = (content: string) => ({
  size: Buffer.byteLength(content),
  sha256: createHash('sha256').update(content).digest('hex'),
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

describe('Rust browser selection and provenance', () => {
  it('uses the unchanged Chromium fixture by default and only enables Rust explicitly', () => {
    expect(browserMode(undefined)).toBe('chromium');
    expect(browserMode('')).toBe('chromium');
    expect(browserMode('chromium')).toBe('chromium');
    expect(browserMode('rust')).toBe('rust');
    expect(() => browserMode('Rust')).toThrow('Unknown VAULTFLARE_BROWSER');
    expect(() => browserMode('typo')).toThrow('Unknown VAULTFLARE_BROWSER');
  });

  it('keeps the default browser command and configured Playwright timeouts', async () => {
    const manifest = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    );
    const config = await readFile(new URL('../playwright.config.ts', import.meta.url), 'utf8');
    expect(manifest.scripts['test:browser']).toBe('playwright test');
    expect(manifest.scripts['test:browser:rust']).toBe(
      'npm run browser:rust:install && VAULTFLARE_BROWSER=rust playwright test --config=playwright.fast.config.ts',
    );
    expect(manifest.scripts['test:browser:rust:full']).toBe(
      'npm run browser:rust:install && VAULTFLARE_BROWSER=rust playwright test',
    );
    expect(manifest.scripts['browser:rust:install']).toBe('node scripts/install-rust-browser.ts');
    expect(config).toContain('timeout: ci ? 180000 : 60000');
    expect(config).toContain('expect: { timeout: ci ? 30000 : 5000 }');
    expect(config).toContain("name: 'desktop-chromium'");
    expect(config).toContain("name: 'mobile-chromium'");
  });

  it('pins one published release, asset and digest instead of latest or a user-supplied executable', () => {
    expect(RUST_BROWSER_RELEASE).toEqual({
      version: 'v0.2.7',
      url: 'https://github.com/h4ckf0r0day/obscura/releases/download/v0.2.7/obscura-x86_64-linux.tar.gz',
      sha256: '11b53d27cd743e00e196e216920e7f3f794cf378e3f1792b8d25d3beabaf9cad',
      size: 72_018_118,
      binaries: { obscura: 80_903_256, 'obscura-worker': 75_983_952 },
    });
    expect(() => assertSupportedPlatform('linux', 'x64')).not.toThrow();
    expect(RUST_BROWSER_ARCHIVE).toContain(join('.cache', 'rust-browser', 'v0.2.7'));
    expect(() => assertSupportedPlatform('darwin', 'x64')).toThrow('Linux x86_64');
    expect(() => assertSupportedPlatform('linux', 'arm64')).toThrow('Linux x86_64');
  });

  it('checks size and SHA-256 of cached bytes, not just a filename or version', async () => {
    const path = join(await temporaryDirectory(), 'archive');
    await writeFile(path, 'trusted');
    await expect(verifyArchive(path, integrityOf('trusted'))).resolves.toBeUndefined();
    await expect(verifyArchive(path, integrityOf('short'))).rejects.toThrow('size mismatch');
    await expect(verifyArchive(path, integrityOf('altered'))).rejects.toThrow('SHA-256 mismatch');
  });

  it.skipIf(process.platform === 'win32')(
    'downloads to a private temporary file and publishes only verified bytes',
    async () => {
      const directory = await temporaryDirectory();
      const path = join(directory, 'cache', 'archive');
      const request = vi.fn(async () => new Response('trusted'));
      await downloadVerifiedArchive(
        'https://release.example.test/asset',
        path,
        integrityOf('trusted'),
        request,
        directory,
      );
      expect(request).toHaveBeenCalledOnce();
      expect(await readFile(path, 'utf8')).toBe('trusted');
      expect(await readdir(join(directory, 'cache'))).toEqual(['archive']);

      // Bad and oversized responses must neither replace good bytes nor leave scratch files.
      await expect(
        downloadVerifiedArchive(
          'https://release.example.test/asset',
          path,
          integrityOf('trusted'),
          async () => new Response('altered'),
          directory,
        ),
      ).rejects.toThrow('verification');
      await expect(
        downloadVerifiedArchive(
          'https://release.example.test/asset',
          path,
          integrityOf('trusted'),
          async () => new Response('too many bytes'),
          directory,
        ),
      ).rejects.toThrow('exceeds');
      await expect(
        downloadVerifiedArchive(
          'https://release.example.test/asset',
          path,
          integrityOf('trusted'),
          async () => new Response(null, { status: 404 }),
          directory,
        ),
      ).rejects.toThrow('HTTP 404');
      expect(await readFile(path, 'utf8')).toBe('trusted');
      expect(await readdir(join(directory, 'cache'))).toEqual(['archive']);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects symlinked or writable cache paths without touching external files',
    async () => {
      const anchor = await temporaryDirectory();
      const outside = await temporaryDirectory();
      const cache = join(anchor, 'cache');
      const external = join(outside, 'archive');
      const destination = join(cache, 'archive');
      const request = vi.fn(async () => new Response('trusted'));
      await writeFile(external, 'outside data');
      await symlink(outside, cache);
      await expect(
        downloadVerifiedArchive(
          'https://release.example.test/a',
          destination,
          integrityOf('trusted'),
          request,
          anchor,
        ),
      ).rejects.toThrow('Unsafe Rust browser cache directory');
      expect(request).not.toHaveBeenCalled();
      expect(await readFile(external, 'utf8')).toBe('outside data');

      await rm(cache);
      await mkdir(cache, { mode: 0o700 });
      await symlink(external, destination);
      await expect(
        downloadVerifiedArchive(
          'https://release.example.test/a',
          destination,
          integrityOf('trusted'),
          request,
          anchor,
        ),
      ).rejects.toThrow('Unsafe Rust browser cache archive');
      expect(await readFile(external, 'utf8')).toBe('outside data');
      await rm(destination);
      await chmod(cache, 0o777);
      await expect(
        downloadVerifiedArchive(
          'https://release.example.test/a',
          destination,
          integrityOf('trusted'),
          request,
          anchor,
        ),
      ).rejects.toThrow('Unsafe Rust browser cache directory');
      await expect(
        downloadVerifiedArchive(
          'https://release.example.test/a',
          external,
          integrityOf('trusted'),
          request,
          anchor,
        ),
      ).rejects.toThrow('escapes the project');
      expect(request).not.toHaveBeenCalled();
      expect(await readFile(external, 'utf8')).toBe('outside data');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a cache anchor owned by another UID',
    async () => {
      const anchor = await temporaryDirectory();
      const request = vi.fn(async () => new Response('trusted'));
      if (!process.getuid) throw new Error('This test requires Unix UIDs.');
      const differentUid = process.getuid() + 1;
      const uid = vi.spyOn(process, 'getuid').mockReturnValue(differentUid);
      try {
        await expect(
          downloadVerifiedArchive(
            'https://release.example.test/a',
            join(anchor, 'cache', 'archive'),
            integrityOf('trusted'),
            request,
            anchor,
          ),
        ).rejects.toThrow('run as the checkout owner or use an owned copy');
        expect(request).not.toHaveBeenCalled();
        expect(await readdir(anchor)).toEqual([]);
      } finally {
        uid.mockRestore();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rechecks cache parents before publishing or cleaning a downloaded archive',
    async () => {
      const anchor = await temporaryDirectory();
      const outside = await temporaryDirectory();
      const cache = join(anchor, 'cache');
      const destination = join(cache, 'archive');
      const request = async () => {
        await rm(cache, { recursive: true });
        await symlink(outside, cache);
        return new Response('trusted');
      };
      await expect(
        downloadVerifiedArchive(
          'https://release.example.test/a',
          destination,
          integrityOf('trusted'),
          request,
          anchor,
        ),
      ).rejects.toThrow('Unsafe Rust browser cache directory');
      expect(await readdir(outside)).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not publish or clean through a parent replaced during streaming',
    async () => {
      const anchor = await temporaryDirectory();
      const outside = await temporaryDirectory();
      const cache = join(anchor, 'cache');
      const destination = join(cache, 'archive');
      let scratchName = '';
      let first = true;
      const request = async () =>
        ({
          ok: true,
          body: {
            getReader: () => ({
              async read() {
                if (!first) return { done: true };
                first = false;
                [scratchName] = await readdir(cache);
                await mkdir(join(outside, scratchName));
                await writeFile(join(outside, scratchName, 'sentinel'), 'untouched');
                await rm(cache, { recursive: true });
                await symlink(outside, cache);
                return { done: false, value: Buffer.from('trusted') };
              },
              async cancel() {},
            }),
          },
        }) as unknown as Response;
      await expect(
        downloadVerifiedArchive(
          'https://release.example.test/a',
          destination,
          integrityOf('trusted'),
          request,
          anchor,
        ),
      ).rejects.toThrow('Unsafe Rust browser cache directory');
      expect(await readdir(join(outside, scratchName))).toEqual(['sentinel']);
      expect(await readFile(join(outside, scratchName, 'sentinel'), 'utf8')).toBe('untouched');
    },
  );

  it('rejects non-loopback, stale, malformed and unexpected readiness data', () => {
    const ready = { pid: 123, host: '127.0.0.1', port: 45678, websocket_path: '/devtools/browser' };
    expect(readyEndpoint(ready, 123)).toBe('ws://127.0.0.1:45678/devtools/browser');
    for (const value of [
      null,
      { ...ready, pid: 124 },
      { ...ready, host: '0.0.0.0' },
      { ...ready, host: 'example.com' },
      { ...ready, port: 0 },
      { ...ready, port: 65536 },
      { ...ready, port: 1.5 },
      { ...ready, websocket_path: '/other' },
    ])
      expect(() => readyEndpoint(value, 123)).toThrow('Invalid Rust browser readiness');
    expect(() => readyEndpoint(ready, undefined)).toThrow('Invalid Rust browser readiness');
  });
});

// This is a synthetic local executable, not the upstream download. It records
// only argument names and the child environment, and never opens a network port.
async function fakeBrowser(
  directory: string,
  mode: 'ready' | 'bad-ready' | 'exit' | 'hang' | 'with-worker' | 'ignore-term',
) {
  const executable = join(directory, 'fake-obscura.mjs');
  const worker = `
const { writeFileSync } = require('node:fs');
process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(join(directory, 'worker-stopped'))}, 'yes'); process.exit(0); });
process.send('ready');
setInterval(() => {}, 1000);
`;
  const script = `#!${process.execPath}
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const dir = ${JSON.stringify(directory)};
writeFileSync(dir + '/args.json', JSON.stringify(args));
writeFileSync(dir + '/env.json', JSON.stringify(process.env));
process.on('SIGTERM', () => {
  if (${JSON.stringify(mode)} === 'ignore-term') writeFileSync(dir + '/got-term', 'yes');
  else {
    writeFileSync(dir + '/stopped', 'yes');
    process.exit(0);
  }
});
if (${JSON.stringify(mode)} === 'exit') process.exit(19);
const publishReady = () => {
  const ready = { pid: process.pid, host: '127.0.0.1', port: 45678, websocket_path: '/devtools/browser' };
  if (${JSON.stringify(mode)} === 'bad-ready') ready.host = '0.0.0.0';
  writeFileSync(args[args.indexOf('--ready-file') + 1], JSON.stringify(ready));
};
if (${JSON.stringify(mode)} === 'with-worker') {
  const worker = spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  worker.on('message', () => {
    writeFileSync(dir + '/worker-pid', String(worker.pid));
    publishReady();
  });
} else if (${JSON.stringify(mode)} !== 'hang') {
  publishReady();
}
// Keep the real child alive to exercise its signal and deadline handling;
// fake timers in the test process cannot control this separate process.
setInterval(() => {}, 1000);
`;
  await writeFile(executable, script, { mode: 0o700 });
  await chmod(executable, 0o700);
  return executable;
}

// These integration checks wait for observed child-process state, not a
// guessed sleep; fake timers cannot control separate OS processes.
async function waitForFile(path: string) {
  const deadline = Date.now() + 5_000;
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

async function waitForProcessExit(pid: number) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      const status = await readFile(`/proc/${pid}/stat`, 'utf8');
      if (status.match(/\)\s+(\S)/)?.[1] === 'Z') return;
    } catch (error) {
      if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
      throw error;
    }
    if (Date.now() >= deadline) throw new Error(`Process ${pid} did not exit`);
    await delay(25);
  }
}

async function startSupervisor(
  directory: string,
  executable: string,
  second?: { directory: string; executable: string },
) {
  const script = join(directory, 'supervisor.mjs');
  await writeFile(
    script,
    `import { appendFileSync, writeFileSync } from 'node:fs';
import { startRustBrowserProcess } from ${JSON.stringify(new URL('../scripts/rust-browser.ts', import.meta.url).href)};
process.on('SIGINT', () => appendFileSync(${JSON.stringify(join(directory, 'existing-handler'))}, 'I'));
process.on('SIGTERM', () => appendFileSync(${JSON.stringify(join(directory, 'existing-handler'))}, 'T'));
await startRustBrowserProcess(${JSON.stringify(executable)}, ${JSON.stringify(directory)}, 5000);
${second ? `await startRustBrowserProcess(${JSON.stringify(second.executable)}, ${JSON.stringify(second.directory)}, 5000);` : ''}
process.on('SIGUSR2', () => process.exit(7));
writeFileSync(${JSON.stringify(join(directory, 'supervisor-ready'))}, 'yes');
setInterval(() => {}, 1000);
`,
  );
  return spawn(process.execPath, [script], { stdio: 'ignore' });
}

async function stopSupervisor(
  owner: ChildProcess,
  exited: Promise<unknown[]>,
  directory: string,
  secondDirectory?: string,
) {
  if (owner.exitCode === null && owner.signalCode === null) {
    owner.kill('SIGTERM');
    const abort = new AbortController();
    try {
      await Promise.race([exited, delay(2_500, undefined, { signal: abort.signal })]);
    } finally {
      abort.abort();
    }
    if (owner.exitCode === null && owner.signalCode === null) {
      for (const location of [directory, secondDirectory]) {
        if (!location) continue;
        try {
          const ready = JSON.parse(await readFile(join(location, 'ready.json'), 'utf8')) as {
            pid: number;
          };
          process.kill(-ready.pid, 'SIGKILL');
        } catch (error) {
          if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? ''))
            throw error;
        }
      }
      owner.kill('SIGKILL');
    }
  }
  await exited.catch(() => {});
}

describe.skipIf(process.platform === 'win32')('Rust browser process lifecycle', () => {
  it('uses a private loopback ephemeral server, strips secrets and reliably stops it', async () => {
    const directory = await temporaryDirectory();
    const executable = await fakeBrowser(directory, 'ready');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'synthetic-token');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'synthetic-secret');
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example.test');
    vi.stubEnv('OBSCURA_CDP_TOKEN', 'synthetic-token');
    const listeners = ['exit', 'SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal));
    const server = await startRustBrowserProcess(executable, directory, 5_000);
    try {
      expect(server.endpoint).toBe('ws://127.0.0.1:45678/devtools/browser');
      const args = JSON.parse(await readFile(join(directory, 'args.json'), 'utf8')) as string[];
      expect(args).toEqual([
        'serve',
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--workers',
        '1',
        '--max-connections',
        '1',
        '--allow-private-network',
        '--ready-file',
        join(directory, 'ready.json'),
      ]);
      const env = JSON.parse(await readFile(join(directory, 'env.json'), 'utf8')) as Record<
        string,
        string
      >;
      expect(env).toEqual({
        PATH: '/usr/bin:/bin',
        HOME: directory,
        TMPDIR: directory,
        LANG: 'C.UTF-8',
      });
    } finally {
      await server.close();
      await server.close();
    }
    expect(['exit', 'SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal))).toEqual(
      listeners,
    );
    expect(await readFile(join(directory, 'stopped'), 'utf8')).toBe('yes');
  });

  it('cleans up an invalid ready server, and reports early exit and timeout', async () => {
    const bad = await temporaryDirectory();
    await expect(
      startRustBrowserProcess(await fakeBrowser(bad, 'bad-ready'), bad, 5_000),
    ).rejects.toThrow('Invalid Rust browser readiness');
    expect(await readFile(join(bad, 'stopped'), 'utf8')).toBe('yes');
    const exited = await temporaryDirectory();
    await expect(
      startRustBrowserProcess(await fakeBrowser(exited, 'exit'), exited, 5_000),
    ).rejects.toThrow('exited before readiness');
    const hung = await temporaryDirectory();
    await expect(
      startRustBrowserProcess(await fakeBrowser(hung, 'hang'), hung, 500),
    ).rejects.toThrow('Timed out');
    const absent = await temporaryDirectory();
    await expect(startRustBrowserProcess(join(absent, 'missing'), absent, 5_000)).rejects.toThrow(
      'failed to start',
    );
  });

  it('does not signal a separate browser process group', async () => {
    const firstDirectory = await temporaryDirectory();
    const secondDirectory = await temporaryDirectory();
    const first = await startRustBrowserProcess(
      await fakeBrowser(firstDirectory, 'ready'),
      firstDirectory,
      5_000,
    );
    let second: { close: () => Promise<void> } | undefined;
    try {
      second = await startRustBrowserProcess(
        await fakeBrowser(secondDirectory, 'ready'),
        secondDirectory,
        5_000,
      );
      const other = JSON.parse(await readFile(join(secondDirectory, 'ready.json'), 'utf8')) as {
        pid: number;
      };
      await first.close();
      expect(() => process.kill(other.pid, 0)).not.toThrow();
    } finally {
      await first.close();
      await second?.close();
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'cleans up workers even after the browser group leader has exited',
    async () => {
      const directory = await temporaryDirectory();
      const server = await startRustBrowserProcess(
        await fakeBrowser(directory, 'with-worker'),
        directory,
        5_000,
      );
      try {
        const ready = JSON.parse(await readFile(join(directory, 'ready.json'), 'utf8')) as {
          pid: number;
        };
        const workerPid = Number(await readFile(join(directory, 'worker-pid'), 'utf8'));
        process.kill(ready.pid, 'SIGKILL');
        await waitForProcessExit(ready.pid);
        await server.close();
        expect(await waitForFile(join(directory, 'worker-stopped'))).toBe('yes');
        await waitForProcessExit(workerPid);
      } finally {
        await server.close();
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'escalates to SIGKILL when the owned browser ignores SIGTERM',
    async () => {
      const directory = await temporaryDirectory();
      const server = await startRustBrowserProcess(
        await fakeBrowser(directory, 'ignore-term'),
        directory,
        5_000,
      );
      try {
        const ready = JSON.parse(await readFile(join(directory, 'ready.json'), 'utf8')) as {
          pid: number;
        };
        await server.close();
        await waitForProcessExit(ready.pid);
      } finally {
        await server.close();
      }
    },
  );

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'cleans up and preserves the incoming %s',
    async (signal) => {
      const directory = await temporaryDirectory();
      const owner = await startSupervisor(directory, await fakeBrowser(directory, 'ready'));
      const exited = once(owner, 'exit');
      try {
        await waitForFile(join(directory, 'supervisor-ready'));
        owner.kill(signal);
        const [code, exitSignal] = await exited;
        expect(code).toBeNull();
        expect(exitSignal).toBe(signal);
        expect(await waitForFile(join(directory, 'stopped'))).toBe('yes');
        expect(await waitForFile(join(directory, 'existing-handler'))).toBe(
          signal === 'SIGINT' ? 'I' : 'T',
        );
      } finally {
        await stopSupervisor(owner, exited, directory);
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'waits for every owned group on signal, including one that ignores SIGTERM',
    async () => {
      const first = await temporaryDirectory();
      const second = await temporaryDirectory();
      const owner = await startSupervisor(first, await fakeBrowser(first, 'ready'), {
        directory: second,
        executable: await fakeBrowser(second, 'ignore-term'),
      });
      const exited = once(owner, 'exit');
      try {
        await waitForFile(join(first, 'supervisor-ready'));
        const other = JSON.parse(await readFile(join(second, 'ready.json'), 'utf8')) as {
          pid: number;
        };
        owner.kill('SIGTERM');
        const [code, signal] = await exited;
        expect(code).toBeNull();
        expect(signal).toBe('SIGTERM');
        expect(await waitForFile(join(first, 'stopped'))).toBe('yes');
        expect(await waitForFile(join(second, 'got-term'))).toBe('yes');
        await waitForProcessExit(other.pid);
      } finally {
        await stopSupervisor(owner, exited, first, second);
      }
    },
  );

  it('cleans its temporary directory when signalled before extraction', async () => {
    const directory = await temporaryDirectory();
    const unsafeParent = await temporaryDirectory();
    await chmod(unsafeParent, 0o777);
    const script = join(directory, 'preparation-supervisor.mjs');
    const marker = join(directory, 'temporary-path');
    await writeFile(
      script,
      `import { createRequire, syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const files = require('node:fs/promises');
const original = files.mkdtemp;
let release;
const signal = new Promise((resolve) => { release = resolve; });
process.on('SIGTERM', () => release());
files.mkdtemp = async (...args) => {
  const temp = await original(...args);
  writeFileSync(${JSON.stringify(marker)}, temp);
  await signal;
  return temp;
};
syncBuiltinESMExports();
process.env.TMPDIR = ${JSON.stringify(unsafeParent)};
// The builtin must be patched before importing the module under test.
const { launchRustBrowser } = await import(${JSON.stringify(new URL('../scripts/rust-browser.ts', import.meta.url).href)});
void launchRustBrowser().catch(() => {});
setInterval(() => {}, 1000);
`,
    );
    const owner = spawn(process.execPath, [script], { stdio: 'ignore' });
    const exited = once(owner, 'exit');
    try {
      const temp = await waitForFile(marker);
      expect(dirname(temp)).toBe('/tmp');
      owner.kill('SIGTERM');
      const [code, signal] = await exited;
      expect(code).toBeNull();
      expect(signal).toBe('SIGTERM');
      await expect(lstat(temp)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await stopSupervisor(owner, exited, directory);
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'kills all owned groups synchronously if the parent exits without teardown',
    async () => {
      const directory = await temporaryDirectory();
      const second = await temporaryDirectory();
      const owner = await startSupervisor(directory, await fakeBrowser(directory, 'ready'), {
        directory: second,
        executable: await fakeBrowser(second, 'ignore-term'),
      });
      const exited = once(owner, 'exit');
      try {
        await waitForFile(join(directory, 'supervisor-ready'));
        const ready = JSON.parse(await readFile(join(directory, 'ready.json'), 'utf8')) as {
          pid: number;
        };
        const other = JSON.parse(await readFile(join(second, 'ready.json'), 'utf8')) as {
          pid: number;
        };
        owner.kill('SIGUSR2');
        const [code] = await exited;
        expect(code).toBe(7);
        await waitForProcessExit(ready.pid);
        await waitForProcessExit(other.pid);
      } finally {
        await stopSupervisor(owner, exited, directory, second);
      }
    },
  );

  it('closes both resources on normal use, test failure, connection failure and close failure', async () => {
    const events: string[] = [];
    const server = {
      endpoint: 'ws://127.0.0.1:45678/devtools/browser',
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
    await withRustBrowser(launch, connect, async () => {
      events.push('use');
    });
    expect(events.splice(0)).toEqual(['use', 'browser', 'server']);
    await expect(
      withRustBrowser(launch, connect, async () => {
        throw new Error('test failed');
      }),
    ).rejects.toThrow('test failed');
    expect(events.splice(0)).toEqual(['browser', 'server']);
    await expect(
      withRustBrowser(
        launch,
        async () => {
          throw new Error('connect failed');
        },
        async () => {},
      ),
    ).rejects.toThrow('connect failed');
    expect(events.splice(0)).toEqual(['server']);
    await expect(
      withRustBrowser(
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
    // Exercise the real timeout: fake timers cannot settle node:timers/promises.
    const never = new AbortController();
    try {
      await expect(
        withRustBrowser(
          launch,
          async () => ({ close: () => delay(60_000, undefined, { signal: never.signal }) }),
          async () => {},
          25,
        ),
      ).rejects.toThrow('Timed out disconnecting');
      expect(events.splice(0)).toEqual(['server']);
    } finally {
      never.abort();
    }
  });
});
