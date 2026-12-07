// Test infrastructure only. The archive and its digest are pinned to the upstream
// Apache-2.0 release, not to a mutable latest URL or an arbitrary executable.
// https://github.com/h4ckf0r0day/obscura/releases/tag/v0.2.7
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, rmSync, type Stats } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const RUST_BROWSER_RELEASE = Object.freeze({
  version: 'v0.2.7',
  url: 'https://github.com/h4ckf0r0day/obscura/releases/download/v0.2.7/obscura-x86_64-linux.tar.gz',
  sha256: '11b53d27cd743e00e196e216920e7f3f794cf378e3f1792b8d25d3beabaf9cad',
  size: 72_018_118,
  binaries: { obscura: 80_903_256, 'obscura-worker': 75_983_952 },
});

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
export const RUST_BROWSER_ARCHIVE = join(
  projectRoot,
  '.cache',
  'rust-browser',
  RUST_BROWSER_RELEASE.version,
  'obscura-x86_64-linux.tar.gz',
);

type Integrity = { size: number; sha256: string };

export function browserMode(value: string | undefined): 'chromium' | 'rust' | 'lightpanda' {
  if (value === undefined || value === '' || value === 'chromium') return 'chromium';
  if (value === 'rust' || value === 'lightpanda') return value;
  throw new Error(
    `Unknown VAULTFLARE_BROWSER ${JSON.stringify(value)}; use chromium, rust or lightpanda.`,
  );
}

export function assertSupportedPlatform(
  platform = process.platform,
  arch = process.arch,
  label = 'Rust browser',
): void {
  if (platform !== 'linux' || arch !== 'x64') {
    throw new Error(`The pinned ${label} release supports Linux x86_64 only.`);
  }
}

type DirectoryInfo = Pick<Stats, 'uid' | 'mode' | 'isDirectory' | 'isSymbolicLink'>;

export function assertSafeRuntimeParents(
  root: DirectoryInfo,
  temporary: DirectoryInfo,
  uid = process.getuid?.(),
): void {
  if (uid === undefined) throw new Error('Cannot determine the browser runtime owner.');
  if (
    !root.isDirectory() ||
    root.isSymbolicLink() ||
    (root.uid !== 0 && root.uid !== uid) ||
    (root.mode & 0o022) !== 0
  )
    throw new Error('Unsafe browser runtime root.');
  if (
    !temporary.isDirectory() ||
    temporary.isSymbolicLink() ||
    (temporary.uid !== 0 && temporary.uid !== uid) ||
    ((temporary.mode & 0o022) !== 0 && (temporary.mode & 0o1000) === 0)
  )
    throw new Error('Unsafe browser runtime temporary parent.');
}

export async function createSafeRuntimeDirectory(engine: 'rust' | 'lightpanda'): Promise<string> {
  // Ignore TMPDIR: another UID must not be able to replace the verified binary.
  assertSafeRuntimeParents(await lstat('/'), await lstat('/tmp'));
  const prefix = engine === 'rust' ? 'vaultflare-rust-browser-' : 'vaultflare-lightpanda-browser-';
  return mkdtemp(join('/tmp', prefix));
}

export async function verifyArchive(
  path: string,
  integrity: Integrity = RUST_BROWSER_RELEASE,
  label = 'Rust browser',
) {
  const info = await stat(path);
  if (!info.isFile() || info.size !== integrity.size)
    throw new Error(`${label} archive size mismatch.`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest('hex') !== integrity.sha256)
    throw new Error(`${label} archive SHA-256 mismatch.`);
}

// The checkout and cache directories must be owned by the running UID.
export async function validateCachePath(
  anchor: string,
  destination: string,
  create: boolean,
  label = 'Rust browser',
) {
  const root = resolve(anchor);
  const path = relative(root, destination);
  if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new Error(`${label} cache path escapes the project.`);
  }
  const rootInfo = await lstat(root);
  if (
    !rootInfo.isDirectory() ||
    rootInfo.isSymbolicLink() ||
    (process.getuid && rootInfo.uid !== process.getuid()) ||
    rootInfo.mode & 0o022
  ) {
    throw new Error(
      `Unsafe ${label} cache anchor; run as the checkout owner or use an owned copy.`,
    );
  }
  const parts = path.split(sep);
  parts.pop();
  let directory = root;
  for (const part of parts) {
    directory = join(directory, part);
    if (create) {
      try {
        await mkdir(directory, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const info = await lstat(directory);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (process.getuid && info.uid !== process.getuid()) ||
      info.mode & 0o022
    ) {
      throw new Error(`Unsafe ${label} cache directory: ${directory}`);
    }
  }
  try {
    const info = await lstat(destination);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      (process.getuid && info.uid !== process.getuid()) ||
      info.mode & 0o022
    ) {
      throw new Error(`Unsafe ${label} cache archive.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// The configurable arguments are test seams; the installer below always supplies
// the immutable upstream URL and integrity values, never environment overrides.
export async function downloadVerifiedArchive(
  url: string,
  destination: string,
  integrity: Integrity,
  request: typeof fetch = fetch,
  anchor = projectRoot,
  label = 'Rust browser',
): Promise<void> {
  await validateCachePath(anchor, destination, true, label);
  const scratch = await mkdtemp(join(dirname(destination), '.download-'));
  const temporary = join(scratch, 'archive');
  try {
    const response = await request(url, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok || !response.body)
      throw new Error(`${label} download failed (HTTP ${response.status}).`);
    await validateCachePath(anchor, destination, false, label);
    const file = await open(temporary, 'wx', 0o600);
    const reader = response.body.getReader();
    let size = 0;
    const hash = createHash('sha256');
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > integrity.size) throw new Error(`${label} download exceeds the pinned size.`);
        hash.update(value);
        await file.writeFile(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      await file.close();
    }
    if (size !== integrity.size || hash.digest('hex') !== integrity.sha256) {
      throw new Error(`${label} download failed pinned size or SHA-256 verification.`);
    }
    await validateCachePath(anchor, destination, false, label);
    await rename(temporary, destination);
  } finally {
    await validateCachePath(anchor, destination, false, label);
    await rm(scratch, { recursive: true, force: true });
  }
}

// Both engines use the same owned-cache and verified replacement rules.
// Configurable arguments are for synthetic tests; production callers pass pins.
export async function installPinnedArchive(
  url: string,
  destination: string,
  integrity: Integrity,
  anchor = projectRoot,
  request: typeof fetch = fetch,
  label = 'Rust browser',
): Promise<string> {
  await validateCachePath(anchor, destination, true, label);
  try {
    await verifyArchive(destination, integrity, label);
    return destination;
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'ENOENT' &&
      (!(error instanceof Error) || !error.message.startsWith(`${label} archive `))
    ) {
      throw error;
    }
    // Leave a corrupt archive untouched until verified replacement is ready.
  }
  await downloadVerifiedArchive(url, destination, integrity, request, anchor, label);
  return destination;
}

export async function installRustBrowser(): Promise<string> {
  assertSupportedPlatform();
  return installPinnedArchive(RUST_BROWSER_RELEASE.url, RUST_BROWSER_ARCHIVE, RUST_BROWSER_RELEASE);
}

async function extractMember(
  archive: string,
  directory: string,
  name: string,
  size: number,
  signal: AbortSignal,
) {
  const destination = join(directory, name);
  const output = await open(destination, 'wx', 0o700);
  try {
    // Stream only the two named, checksum-verified regular members to files that
    // we created. Never let tar extract archive-supplied paths or symlinks.
    const child = spawn('tar', ['-xzOf', archive, '--', name], {
      stdio: ['ignore', output.fd, 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      signal,
    });
    // Wait for close even on abort: events.once rejects before the tar child
    // has necessarily exited and released the temporary output file.
    const result = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
      let failure: Error | undefined;
      child.once('error', (error) => {
        failure = error;
      });
      child.once('close', (code) => resolve({ code, error: failure }));
    });
    if (result.error) throw result.error;
    if (result.code !== 0) {
      throw new Error(
        `Could not extract pinned Rust browser member ${name} (exit ${result.code}).`,
      );
    }
  } finally {
    await output.close();
  }
  if ((await stat(destination)).size !== size)
    throw new Error(`Unexpected Rust browser member ${name}.`);
}

type Ready = { pid: number; host: string; port: number; websocket_path: string };

export function readyEndpoint(value: unknown, pid: number | undefined): string {
  if (typeof value !== 'object' || value === null)
    throw new Error('Invalid Rust browser readiness file.');
  const ready = value as Partial<Ready>;
  if (
    !pid ||
    ready.pid !== pid ||
    ready.host !== '127.0.0.1' ||
    !Number.isInteger(ready.port) ||
    !ready.port ||
    ready.port < 1 ||
    ready.port > 65535 ||
    ready.websocket_path !== '/devtools/browser'
  ) {
    throw new Error('Invalid Rust browser readiness file.');
  }
  return `ws://127.0.0.1:${ready.port}/devtools/browser`;
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals | 0): boolean {
  if (!pid) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

export async function stopProcess(child: ChildProcess, closed: Promise<void>) {
  // The group can still contain a worker after its original leader exits.
  if (signalGroup(child.pid, 'SIGTERM')) {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && signalGroup(child.pid, 0)) await delay(50);
    signalGroup(child.pid, 'SIGKILL');
  }
  await closed;
}

type OwnedResource = { close: () => Promise<void>; force: () => void };
const resources = new Set<OwnedResource>();
let terminating = false;

// Must be checked before spawning: registerResource can reject during shutdown.
export function assertBrowserAvailable(label = 'Rust browser') {
  if (terminating) throw new Error(`${label} shutdown is already in progress.`);
}

function removeSignalHandlers() {
  process.removeListener('exit', forceCleanup);
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', terminate);
}

function forceCleanup() {
  for (const resource of [...resources].reverse()) {
    try {
      resource.force();
    } catch {
      // Exit handlers cannot wait or recover from OS-level failures.
    }
  }
}

function forwardSignal(signal: 'SIGINT' | 'SIGTERM') {
  if (terminating) return;
  terminating = true;
  void (async () => {
    while (resources.size) {
      await Promise.allSettled([...resources].map((resource) => resource.close()));
    }
    removeSignalHandlers();
    // Other listeners have already seen the signal; restore the default only
    // when all of our resources are closed and the process is about to exit.
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  })();
}

function interrupt() {
  forwardSignal('SIGINT');
}
function terminate() {
  forwardSignal('SIGTERM');
}

export function registerResource(
  cleanup: () => Promise<void>,
  force: () => void,
  label = 'Rust browser',
) {
  assertBrowserAvailable(label);
  let closing: Promise<void> | undefined;
  const resource: OwnedResource = {
    force,
    close: () => {
      closing ??= (async () => {
        try {
          await cleanup();
        } finally {
          resources.delete(resource);
          if (!resources.size && !terminating) removeSignalHandlers();
        }
      })();
      return closing;
    },
  };
  if (!resources.size) {
    process.once('exit', forceCleanup);
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
  }
  resources.add(resource);
  return resource.close;
}

// One isolated loopback server per Playwright worker; the caller supplies an
// already verified executable in a private temporary directory.
export async function startRustBrowserProcess(
  executable: string,
  directory: string,
  timeoutMs = process.env.CI ? 90_000 : 30_000,
): Promise<{ endpoint: string; close: () => Promise<void> }> {
  if (terminating) throw new Error('Rust browser shutdown is already in progress.');
  const readyFile = join(directory, 'ready.json');
  const child = spawn(
    executable,
    [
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
      readyFile,
    ],
    {
      detached: true,
      cwd: directory,
      // Do not give the engine cloud credentials, proxy settings, the user's
      // home, or any other inherited environment. Local access is test-only.
      env: { PATH: '/usr/bin:/bin', HOME: directory, TMPDIR: directory, LANG: 'C.UTF-8' },
      stdio: 'ignore',
    },
  );
  let failure: Error | undefined;
  let didClose = false;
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
  const close = registerResource(
    () => stopProcess(child, closed),
    () => {
      signalGroup(child.pid, 'SIGKILL');
    },
  );
  try {
    const deadline = Date.now() + timeoutMs;
    let incompleteJson = false;
    for (;;) {
      if (failure) throw new Error(`Rust browser failed to start: ${failure.message}`);
      if (didClose) {
        throw new Error(`Rust browser exited before readiness (exit ${child.exitCode}).`);
      }
      try {
        const contents = await readFile(readyFile, 'utf8');
        let data: unknown;
        try {
          data = JSON.parse(contents);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          incompleteJson = true;
        }
        if (data !== undefined) return { endpoint: readyEndpoint(data, child.pid), close };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (Date.now() >= deadline) {
        if (incompleteJson) throw new Error('Invalid Rust browser readiness file.');
        throw new Error('Timed out waiting for Rust browser readiness.');
      }
      await delay(50);
    }
  } catch (error) {
    await close();
    throw error;
  }
}

export async function launchRustBrowser(): Promise<{
  endpoint: string;
  close: () => Promise<void>;
}> {
  assertSupportedPlatform();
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
  );
  const preparation = (async () => {
    directory = await createSafeRuntimeDirectory('rust');
    abort.signal.throwIfAborted();
    const archive = join(directory, 'release.tar.gz');
    try {
      await validateCachePath(projectRoot, RUST_BROWSER_ARCHIVE, false);
      abort.signal.throwIfAborted();
      // Verify the private copy: a changed or corrupt shared cache cannot be run.
      await copyFile(RUST_BROWSER_ARCHIVE, archive);
      abort.signal.throwIfAborted();
      await verifyArchive(archive);
      abort.signal.throwIfAborted();
    } catch (error) {
      if (abort.signal.aborted) throw error;
      if (error instanceof Error && error.message.startsWith('Unsafe Rust browser cache anchor')) {
        throw error;
      }
      throw new Error(
        'Pinned Rust browser archive missing or invalid; run npm run browser:rust:install.',
        { cause: error },
      );
    }
    for (const [name, size] of Object.entries(RUST_BROWSER_RELEASE.binaries)) {
      abort.signal.throwIfAborted();
      await extractMember(archive, directory, name, size, abort.signal);
    }
    await rm(archive);
    abort.signal.throwIfAborted();
    server = await startRustBrowserProcess(join(directory, 'obscura'), directory);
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

// Shared by the fixture and regression tests. Teardown also covers connection
// and test failures, and a failed browser.close must not leak the server.
export async function withBrowser<T extends { close: () => Promise<void> }>(
  launch: typeof launchRustBrowser,
  connect: (endpoint: string) => Promise<T>,
  use: (browser: T) => Promise<void>,
  disconnectTimeoutMs = 5_000,
  label = 'Rust browser',
): Promise<void> {
  const server = await launch();
  let browser: T | undefined;
  try {
    browser = await connect(server.endpoint);
    await use(browser);
  } finally {
    try {
      if (browser) {
        const abort = new AbortController();
        try {
          await Promise.race([
            browser.close(),
            delay(disconnectTimeoutMs, undefined, { signal: abort.signal }).then(() => {
              throw new Error(`Timed out disconnecting from ${label}.`);
            }),
          ]);
        } finally {
          abort.abort();
        }
      }
    } finally {
      await server.close();
    }
  }
}

// Preserve the original public helper for the existing Rust fixture/tests.
export const withRustBrowser = withBrowser;
