import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { parse, printParseErrorCode } from 'jsonc-parser';

const [target, ...flags] = process.argv.slice(2);
if (!['staging', 'production'].includes(target) || flags.some((flag) => flag !== '--write'))
  throw new Error('Choose staging or production, optionally followed by --write');

const root = process.cwd();
const errors = [];
const config = parse(readFileSync(resolve(root, 'wrangler.jsonc'), 'utf8'), errors, {
  allowTrailingComma: true,
});
if (errors.length)
  throw new Error(`Invalid Wrangler JSONC: ${printParseErrorCode(errors[0].error)}`);
if (!config || typeof config !== 'object' || !config.env?.[target])
  throw new Error('Configure the deployment environment');
const environment = structuredClone(config.env[target]);
const overrideKeys = [
  'VAULTFLARE_APP_ORIGIN',
  'VAULTFLARE_ACCESS_ISSUER',
  'VAULTFLARE_ACCESS_AUDIENCE',
  'VAULTFLARE_D1_DATABASE_ID',
];
const supplied = overrideKeys.filter((key) => process.env[key] !== undefined);
if (supplied.length && supplied.length !== overrideKeys.length)
  throw new Error('Configure all four environment-scoped VAULTFLARE deployment variables');
if (supplied.length) {
  environment.vars = {
    ...environment.vars,
    APP_ORIGIN: process.env.VAULTFLARE_APP_ORIGIN,
    ACCESS_ISSUER: process.env.VAULTFLARE_ACCESS_ISSUER,
    ACCESS_AUDIENCE: process.env.VAULTFLARE_ACCESS_AUDIENCE,
  };
  if (!Array.isArray(environment.d1_databases) || environment.d1_databases.length !== 1)
    throw new Error('Configure exactly one D1 database binding');
  environment.d1_databases[0].database_id = process.env.VAULTFLARE_D1_DATABASE_ID;
  try {
    environment.routes = [
      { pattern: new URL(environment.vars.APP_ORIGIN).host, custom_domain: true },
    ];
  } catch {
    throw new Error('Configure the HTTPS hostname');
  }
}

const effective = { ...config, ...environment };
delete effective.env;
delete effective.$schema;
const values = effective.vars ?? {};
let origin;
try {
  origin = new URL(values.APP_ORIGIN);
} catch {
  throw new Error('Configure the HTTPS hostname');
}
if (
  origin.protocol !== 'https:' ||
  origin.origin !== values.APP_ORIGIN ||
  origin.port ||
  isIP(origin.hostname) ||
  !origin.hostname.includes('.') ||
  /REPLACE|PLACEHOLDER|\.invalid$/i.test(origin.hostname)
)
  throw new Error('Configure the HTTPS hostname');
if (
  !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(values.ACCESS_ISSUER ?? '') ||
  /REPLACE|PLACEHOLDER|your-team/i.test(values.ACCESS_ISSUER ?? '') ||
  !/^[a-f0-9]{64}$/.test(values.ACCESS_AUDIENCE ?? '') ||
  /^0{64}$/.test(values.ACCESS_AUDIENCE ?? '')
)
  throw new Error('Configure the Access issuer and application audience');
if (
  !Array.isArray(effective.routes) ||
  effective.routes.length !== 1 ||
  effective.routes[0].pattern !== origin.hostname ||
  effective.routes[0].custom_domain !== true
)
  throw new Error('Configure the protected custom domain route');
const databases = effective.d1_databases;
if (
  !Array.isArray(databases) ||
  databases.length !== 1 ||
  databases[0].binding !== 'DB' ||
  !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(databases[0].database_id ?? '') ||
  databases[0].database_id === '00000000-0000-0000-0000-000000000000' ||
  typeof databases[0].database_name !== 'string' ||
  !databases[0].database_name ||
  databases[0].migrations_dir !== 'migrations' ||
  databases[0].migrations_pattern !== undefined
)
  throw new Error('Configure the D1 database ID and migrations binding');
if (
  effective.workers_dev !== false ||
  effective.preview_urls !== false ||
  effective.assets?.run_worker_first !== true ||
  effective.assets?.binding !== 'ASSETS' ||
  effective.assets?.directory !== './dist' ||
  effective.main !== 'worker/index.ts' ||
  effective.build?.command !== undefined
)
  throw new Error('Application protection settings are required');
if (
  !/^[a-f0-9]{32}$/.test(process.env.CLOUDFLARE_ACCOUNT_ID ?? '') ||
  /^0{32}$/.test(process.env.CLOUDFLARE_ACCOUNT_ID ?? '') ||
  !(process.env.CLOUDFLARE_API_TOKEN ?? '').trim() ||
  /REPLACE|PLACEHOLDER|^changeme$/i.test(process.env.CLOUDFLARE_API_TOKEN ?? '')
)
  throw new Error('Configure real protected Cloudflare CI credentials; placeholders cannot deploy');

if (flags.includes('--write')) {
  const output = resolve(root, 'build', `deploy-${target}.json`);
  const worker = resolve(root, 'build', 'worker.js');
  try {
    if (!lstatSync(worker).isFile()) throw new Error();
  } catch {
    throw new Error('A built Worker artifact is required before preparing deployment');
  }
  effective.name = `${config.name}-${target}`;
  effective.main = worker;
  effective.no_bundle = true;
  effective.find_additional_modules = false;
  effective.minify = false;
  effective.assets = { ...effective.assets, directory: resolve(root, effective.assets.directory) };
  effective.d1_databases = databases.map((database) => ({
    ...database,
    migrations_dir: resolve(root, database.migrations_dir),
  }));
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(effective, null, 2)}\n`, { mode: 0o600 });
  console.log(`Validated and prepared build/deploy-${target}.json. No deployment performed.`);
} else {
  console.log(`Validated deployment configuration for ${target}. No deployment performed.`);
}
