import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { posix, resolve } from 'node:path';

const folder = resolve('build/extensions');
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const sums = await readFile(resolve(folder, 'SHA256SUMS'), 'utf8');
const forbidden =
  /\b(?:importScripts\s*\(|sourceMappingURL\s*=)|127\.0\.0\.1|localhost:419[0-3]|fixture-user|browser-test\.cloudflareaccess/i;
for (const [kind, name] of [
  ['chromium', 'vaultflare-chromium.zip'],
  ['firefox', 'vaultflare-firefox.xpi'],
]) {
  const archive = resolve(folder, name);
  const digest = createHash('sha256')
    .update(await readFile(archive))
    .digest('hex');
  assert.ok(sums.split('\n').includes(`${digest}  ${name}`), `Invalid checksum for ${name}`);
  execFileSync('unzip', ['-tq', archive]);
  const files = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' }).trim().split('\n');
  assert.equal(new Set(files).size, files.length);
  for (const file of files)
    if (file !== 'LICENSES.txt')
      assert.match(file, /^(?:assets\/)?[\w.-]+\.(?:html|js|css|png|svg|wasm|json)$/);
  const load = (file) => execFileSync('unzip', ['-p', archive, file], { encoding: 'utf8' });
  assert.equal(load('LICENSES.txt'), await readFile('public/LICENSES.txt', 'utf8'));
  const manifest = JSON.parse(load('manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, version);
  assert.equal(manifest.incognito, 'not_allowed');
  assert.deepEqual(manifest.permissions, [
    'activeTab',
    'scripting',
    'storage',
    ...(kind === 'chromium' ? ['offscreen'] : []),
  ]);
  assert.deepEqual(manifest.optional_host_permissions, ['https://*/*']);
  assert.deepEqual(manifest.web_accessible_resources, [
    { resources: ['menu.html'], matches: ['https://*/*'] },
  ]);
  for (const name of ['host_permissions', 'content_scripts', 'externally_connectable'])
    assert.equal(manifest[name], undefined);
  const csp = manifest.content_security_policy.extension_pages;
  assert.ok(csp.includes("script-src 'self' 'wasm-unsafe-eval'"));
  assert.ok(csp.includes("object-src 'none'"));
  assert.doesNotMatch(csp, /unsafe-inline|'unsafe-eval'|https?:/i);
  assert.deepEqual(
    manifest.background,
    kind === 'chromium'
      ? { service_worker: 'background.js' }
      : { scripts: ['crypto-host.js', 'background.js'] },
  );
  if (kind === 'firefox')
    assert.equal(
      manifest.browser_specific_settings.gecko.id,
      '{37df6cc3-3284-4fe7-9320-d2e96f7d134e}',
    );
  for (const file of [
    'icon.png',
    'icon.svg',
    'site.js',
    'transport.js',
    'background.js',
    'crypto-host.js',
    'menu.html',
    'approval.html',
    manifest.action.default_popup,
    manifest.options_ui.page,
  ])
    assert.ok(files.includes(file), `Missing ${file}`);
  assert.equal(files.includes('offscreen.html'), kind === 'chromium');
  const worker = files.find((file) => /^assets\/crypto\.worker-[\w-]+\.js$/.test(file));
  assert.ok(worker && load(worker).includes('WebAssembly'), 'The local worker must bundle WASM');
  for (const file of files.filter((file) => /\.(?:html|css|js|json|svg)$/.test(file))) {
    const body = load(file);
    assert.doesNotMatch(body, forbidden, `Forbidden delivery feature in ${file}`);
    if (!file.endsWith('.html')) continue;
    for (const [, attributes] of body.matchAll(/<script\s*([^>]*)>/gi))
      assert.match(attributes, /\bsrc="[^"\s]+"/i);
    for (const [, asset] of body.matchAll(/\b(?:src|href)="([^"]+)"/gi)) {
      assert.doesNotMatch(asset, /^(?:[a-z]+:|\/)|\.\./i);
      assert.ok(
        files.includes(posix.join(posix.dirname(file), asset)),
        `Missing local asset ${asset}`,
      );
    }
  }
  console.log(`${name} SHA-256 ${digest}: archive root, local assets, CSP and grants verified.`);
}
