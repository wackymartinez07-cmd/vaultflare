// Lightpanda is a Zig browser, not Obscura. The official 1.0.4 Linux asset is
// a raw executable. GitHub's release may be replaced, so its pinned byte length
// and SHA-256, not the versioned URL alone, define the artifact identity.
// https://github.com/lightpanda-io/browser/releases/tag/1.0.4
// https://api.github.com/repos/lightpanda-io/browser/releases/tags/1.0.4
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, rmSync } from 'node:fs';
import { chmod, copyFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  assertBrowserAvailable,
  assertSupportedPlatform,
  createSafeRuntimeDirectory,
  installPinnedArchive,
  registerResource,
  stopProcess,
  validateCachePath,
  verifyArchive,
} from './rust-browser.ts';

export const LIGHTPANDA_RELEASE = Object.freeze({
  version: '1.0.4',
  url: 'https://github.com/lightpanda-io/browser/releases/download/1.0.4/lightpanda-x86_64-linux',
  sha256: '7d22651129901203abdb95c64f49069c49e88f5211f4d8c4c6828c123c4adab4',
  size: 77_649_224,
});

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
export const LIGHTPANDA_ASSET = join(
  projectRoot,
  '.cache',
  'lightpanda-browser',
  LIGHTPANDA_RELEASE.version,
  'lightpanda-x86_64-linux',
);
// Shared installer terminology: the cached asset is raw, not a tarball.
export const LIGHTPANDA_ARCHIVE = LIGHTPANDA_ASSET;
const label = 'Lightpanda browser';

export async function installLightpandaBrowser(): Promise<string> {
  assertSupportedPlatform(process.platform, process.arch, label);
  return installPinnedArchive(
    LIGHTPANDA_RELEASE.url,
    LIGHTPANDA_ASSET,
    LIGHTPANDA_RELEASE,
    projectRoot,
    fetch,
    label,
  );
}

// Version 1.0.4 logs the actual bound address *after* bind/listen, including
// when --port 0 asks the kernel for a free port. Do not guess a port, connect
// to a pre-existing service, or trust a non-loopback advertised endpoint.
export function lightpandaReadyEndpoint(line: string): string | undefined {
  if (!line.includes('$scope=note $level=note $msg="server running"')) return undefined;
  const match = line.match(
    /^\$time=\d+ \$scope=note \$level=note \$msg="server running" address=127\.0\.0\.1:(\d{1,5})(?: |$)/,
  );
  const port = match ? Number(match[1]) : 0;
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error('Invalid Lightpanda browser readiness address.');
  return `ws://127.0.0.1:${port}/`;
}

// The executable is a verified private copy in production; this seam also lets
// tests provide a synthetic process without executing upstream native code.
export async function startLightpandaBrowserProcess(
  executable: string,
  directory: string,
  timeoutMs = process.env.CI ? 90_000 : 30_000,
): Promise<{ endpoint: string; close: () => Promise<void> }> {
  assertBrowserAvailable(label);
  const child = spawn(
    executable,
    [
      'serve',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--log-format',
      'logfmt',
      // Serve disables these by default. In particular, workers are needed
      // for vault crypto and stylesheets for honest visibility calculations.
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
    ],
    {
      detached: true,
      cwd: directory,
      // Never inherit credentials, proxies or the user's home; disable telemetry
      // and credential-bearing crash dumps using the documented upstream flags.
      env: {
        PATH: '/usr/bin:/bin',
        HOME: directory,
        TMPDIR: directory,
        LANG: 'C.UTF-8',
        LIGHTPANDA_DISABLE_TELEMETRY: '1',
        LIGHTPANDA_DISABLE_CORE_DUMP: '1',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let failure: Error | undefined;
  let didClose = false;
  let endpoint: string | undefined;
  let waiting = true;
  let buffer = '';
  child.once('error', (error) => {
    failure = error;
  });
  const closed = once(child, 'close').then(
    () => {
      didClose = true;
    },
    (error: Error) => {
      failure = error;
    },
  );
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (!waiting) return; // Keep draining, but never retain page/browser logs.
    buffer += chunk;
    if (Buffer.byteLength(buffer, 'utf8') > 65_536) {
      failure = new Error('Lightpanda browser readiness output exceeded its limit.');
      waiting = false;
      buffer = '';
      return;
    }
    let newline: number;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      try {
        endpoint = lightpandaReadyEndpoint(line);
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        waiting = false;
        buffer = '';
        return;
      }
      if (endpoint) {
        waiting = false;
        buffer = '';
        return;
      }
    }
  });
  const close = registerResource(
    () => stopProcess(child, closed),
    () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    },
    label,
  );
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (failure) throw new Error(`Lightpanda browser failed to start: ${failure.message}`);
      if (didClose) {
        throw new Error(`Lightpanda browser exited before readiness (exit ${child.exitCode}).`);
      }
      if (endpoint) return { endpoint, close };
      if (Date.now() >= deadline)
        throw new Error('Timed out waiting for Lightpanda browser readiness.');
      await delay(50);
    }
  } catch (error) {
    await close();
    throw error;
  }
}

export async function launchLightpandaBrowser(): Promise<{
  endpoint: string;
  close: () => Promise<void>;
}> {
  assertSupportedPlatform(process.platform, process.arch, label);
  const abort = new AbortController();
  let directory: string | undefined;
  let server: { endpoint: string; close: () => Promise<void> } | undefined;
  const close = registerResource(
    async () => {
      abort.abort();
      await preparation?.catch(() => {});
      try {
        await server?.close();
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    },
    () => {
      abort.abort();
      if (directory) rmSync(directory, { recursive: true, force: true });
    },
    label,
  );
  const preparation = (async () => {
    directory = await createSafeRuntimeDirectory('lightpanda');
    abort.signal.throwIfAborted();
    const executable = join(directory, 'lightpanda');
    try {
      await validateCachePath(projectRoot, LIGHTPANDA_ASSET, false, label);
      abort.signal.throwIfAborted();
      // Only the verified private copy is made executable and ever launched.
      await copyFile(LIGHTPANDA_ASSET, executable, constants.COPYFILE_EXCL);
      abort.signal.throwIfAborted();
      await verifyArchive(executable, LIGHTPANDA_RELEASE, label);
      abort.signal.throwIfAborted();
      await chmod(executable, 0o700);
      abort.signal.throwIfAborted();
    } catch (error) {
      if (abort.signal.aborted) throw error;
      if (error instanceof Error && error.message.startsWith(`Unsafe ${label} cache`)) throw error;
      throw new Error(
        'Pinned Lightpanda browser asset missing or invalid; run npm run browser:lightpanda:install.',
        { cause: error },
      );
    }
    server = await startLightpandaBrowserProcess(executable, directory);
    return server;
  })();
  try {
    const started = await preparation;
    return { endpoint: started.endpoint, close };
  } catch (error) {
    await close();
    throw error;
  }
}
