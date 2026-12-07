import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
let worker;
try {
  if (!lstatSync('build/worker.js').isFile()) throw new Error();
  worker = readFileSync('build/worker.js', 'utf8');
} catch {
  throw new Error('Bundled Worker artifact build/worker.js is required');
}
assert(
  /\bexport\s+(?:default\b|\{[^}]*\bdefault\b[^}]*\})/.test(worker),
  'Bundled Worker must have a default export',
);
assert(
  !/^\s*import\s*(?:[({*'"]|[A-Za-z_$])/m.test(worker) &&
    !/^\s*export\s+(?:\*|\{[^}]*\})\s+from\s+['"]/m.test(worker),
  'Bundled Worker must not contain static external imports',
);
const html = readFileSync('dist/index.html', 'utf8');
assert(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), 'Inline scripts must not ship');
assert(!/https?:\/\//i.test(html), 'No external runtime resources in the HTML shell');
const scripts = readdirSync('dist/assets').filter((file) => file.endsWith('.js'));
assert(
  scripts.some((file) => file.startsWith('crypto.worker-')),
  'Crypto must remain in a dedicated worker',
);
const serviceWorker = readFileSync('dist/sw.js', 'utf8');
assert(
  !/cache\.put|cache\.add|localStorage|indexedDB/.test(serviceWorker),
  'Service worker must not persist vault or application responses',
);
const dependencies = JSON.parse(readFileSync('package.json', 'utf8'));
for (const group of [dependencies.dependencies, dependencies.devDependencies]) {
  assert(
    Object.values(group).every((version) => /^\d+\.\d+\.\d+$/.test(version)),
    'Pin stable dependency versions',
  );
}
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
assert(lock.lockfileVersion >= 3, 'Require a modern dependency lockfile');
function assetFiles(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return assetFiles(path);
      assert(entry.isFile(), 'Frontend artifact must contain only regular files and directories');
      return [path];
    });
}

const [action, ...manifests] = process.argv.slice(2);
if (action !== undefined) {
  const files = ['build/worker.js', ...assetFiles('dist')];
  const contents = `${JSON.stringify(
    files.map((path) => ({
      path,
      sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
    })),
    null,
    2,
  )}\n`;
  if (action === '--write-artifact-manifest' && manifests.length === 1) {
    writeFileSync(manifests[0], contents);
  } else if (action === '--verify-artifact-manifests' && manifests.length > 0) {
    for (const manifest of manifests)
      assert.equal(readFileSync(manifest, 'utf8'), contents, 'Build artifact manifest mismatch');
  } else {
    throw new Error('Choose --write-artifact-manifest or --verify-artifact-manifests');
  }
}
console.log('Build policy checks passed. These checks do not replace a security review.');
