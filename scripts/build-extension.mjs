import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build as bundle } from 'esbuild';
import { build } from 'vite';

const dir = resolve('build/extensions');
const chromium = resolve(dir, 'chromium');
const firefox = resolve(dir, 'firefox');
const configFile = 'vite.extension.config.ts';
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
await build({ configFile });
await build({ configFile, mode: 'crypto-host' });
await bundle({
  entryPoints: ['extension/background.ts', 'extension/site.ts', 'extension/transport.ts'],
  outdir: chromium,
  bundle: true,
  minify: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
});
await Promise.all(
  ['offscreen.html', 'icon.png'].map((file) => cp(`extension/${file}`, resolve(chromium, file))),
);
await cp('public/icon.svg', resolve(chromium, 'icon.svg'));
await cp('public/LICENSES.txt', resolve(chromium, 'LICENSES.txt'));
await rm(firefox, { recursive: true, force: true });
await cp(chromium, firefox, { recursive: true });
await rm(resolve(firefox, 'offscreen.html'));

const shared = {
  manifest_version: 3,
  name: 'Vaultflare',
  description: 'Unlock Vaultflare and fill or save logins on sites you choose.',
  version,
  incognito: 'not_allowed',
  action: { default_popup: 'popup.html', default_title: 'Vaultflare', default_icon: 'icon.png' },
  options_ui: { page: 'settings.html', open_in_tab: true },
  icons: { 128: 'icon.png' },
  optional_host_permissions: ['https://*/*'],
  content_security_policy: {
    extension_pages:
      "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'",
  },
  web_accessible_resources: [{ resources: ['menu.html'], matches: ['https://*/*'] }],
};
const manifests = [
  [
    chromium,
    'vaultflare-chromium.zip',
    {
      ...shared,
      minimum_chrome_version: '120',
      permissions: ['activeTab', 'scripting', 'storage', 'offscreen'],
      background: { service_worker: 'background.js' },
    },
  ],
  [
    firefox,
    'vaultflare-firefox.xpi',
    {
      ...shared,
      permissions: ['activeTab', 'scripting', 'storage'],
      background: { scripts: ['crypto-host.js', 'background.js'] },
      browser_specific_settings: {
        gecko: {
          id: '{37df6cc3-3284-4fe7-9320-d2e96f7d134e}',
          strict_min_version: '128.0',
          data_collection_permissions: { required: ['none'] },
        },
      },
    },
  ],
];
const checksums = [];
async function files(folder, prefix = '') {
  const result = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = `${prefix}${entry.name}`;
    if (entry.isDirectory()) result.push(...(await files(resolve(folder, entry.name), `${path}/`)));
    else result.push(path);
  }
  return result.sort();
}
for (const [folder, name, manifest] of manifests) {
  await writeFile(resolve(folder, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const archive = resolve(dir, name);
  await rm(archive, { force: true });
  const assets = await files(folder);
  const time = new Date('2000-01-01T00:00:00Z');
  await Promise.all(assets.map((asset) => utimes(resolve(folder, asset), time, time)));
  execFileSync('zip', ['-q', '-X', archive, ...assets], {
    cwd: folder,
    env: { ...process.env, TZ: 'UTC' },
  });
  checksums.push(
    `${createHash('sha256')
      .update(await readFile(archive))
      .digest('hex')}  ${name}`,
  );
}
await writeFile(resolve(dir, 'SHA256SUMS'), `${checksums.join('\n')}\n`);
