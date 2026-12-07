import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const target = process.argv[2];
if (!['staging', 'production'].includes(target)) throw new Error('Choose staging or production');
const config = JSON.parse(readFileSync(resolve('build', `deploy-${target}.json`), 'utf8'));
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!/^[a-f0-9]{32}$/.test(account ?? '') || !token)
  throw new Error('Cloudflare deployment credentials are required');
const allowedEmail = process.env.VAULTFLARE_ACCESS_ALLOWED_EMAIL;
if (
  target === 'production' &&
  !/^[A-Za-z0-9.!#$%&'+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(allowedEmail ?? '')
)
  throw new Error('Configure one exact production VAULTFLARE_ACCESS_ALLOWED_EMAIL');
const base = 'https://api.cloudflare.com/client/v4';
async function read(path) {
  let response;
  try {
    response = await fetch(`${base}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error('Cloudflare read-only preflight could not reach the API');
  }
  if (!response.ok)
    throw new Error(
      `Cloudflare read-only preflight denied (HTTP ${response.status}); check token permissions`,
    );
  let envelope;
  try {
    envelope = await response.json();
  } catch {
    throw new Error('Cloudflare returned an invalid read-only preflight response');
  }
  if (!envelope.success) throw new Error('Cloudflare did not confirm read-only preflight');
  return envelope;
}
async function all(path) {
  const items = [];
  for (let page = 1; page <= 100; page++) {
    const envelope = await read(`${path}${path.includes('?') ? '&' : '?'}per_page=50&page=${page}`);
    if (!Array.isArray(envelope.result)) throw new Error('Unexpected Cloudflare list response');
    items.push(...envelope.result);
    const pages = envelope.result_info?.total_pages;
    if (typeof pages === 'number' ? page >= pages : envelope.result.length < 50) return items;
  }
  throw new Error('Cloudflare inventory exceeded the bounded safety check');
}

const origin = new URL(config.vars.APP_ORIGIN);
if (config.routes?.length !== 1 || config.routes[0].pattern !== origin.hostname)
  throw new Error('Prepared deployment route does not match the application origin');
const zones = await all(`/zones?account.id=${account}`);
const matchingZones = zones
  .filter((zone) => origin.hostname === zone.name || origin.hostname.endsWith(`.${zone.name}`))
  .sort((a, b) => b.name.length - a.name.length);
const zone = matchingZones[0];
if (!zone || zone.status !== 'active')
  throw new Error('Application hostname has no active intended DNS zone');
const records = await all(
  `/zones/${zone.id}/dns_records?name=${encodeURIComponent(origin.hostname)}`,
);
const domains = await all(`/accounts/${account}/workers/domains`);
const domain = domains.find((item) => item.hostname === origin.hostname);
if (domain && domain.service !== config.name)
  throw new Error('Application hostname belongs to another Worker; refusing to replace it');
if (!domain && records.length)
  throw new Error('Application hostname has existing DNS records; refusing unattended replacement');

const database = (
  await read(`/accounts/${account}/d1/database/${config.d1_databases[0].database_id}`)
).result;
if (database?.name !== config.d1_databases[0].database_name)
  throw new Error('D1 database name or account does not match the intended environment');
const organization = (await read(`/accounts/${account}/access/organizations`)).result;
if (`https://${organization?.auth_domain}` !== config.vars.ACCESS_ISSUER)
  throw new Error('Access team issuer does not match the intended account');
const apps = await all(`/accounts/${account}/access/apps`);
const app = apps.find(
  (item) => item.domain === origin.hostname && item.aud === config.vars.ACCESS_AUDIENCE,
);
if (!app || app.type !== 'self_hosted')
  throw new Error('The hostname is not protected by the intended Access application');
function coversHostname(application) {
  const targets = [
    application.domain,
    ...(application.destinations ?? [])
      .filter((destination) => destination.type === 'public')
      .map((destination) => destination.uri),
  ];
  return targets.some((target) => {
    if (typeof target !== 'string') return false;
    const hostname = target
      .replace(/^https?:\/\//, '')
      .split('/')[0]
      .toLowerCase();
    const pattern = hostname
      .split('*')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    return new RegExp(`^${pattern}$`).test(origin.hostname);
  });
}
if (apps.some((candidate) => candidate.id !== app.id && coversHostname(candidate)))
  throw new Error(
    'Another Access application overlaps the hostname; resolve path or wildcard policies first',
  );
const policies = await all(`/accounts/${account}/access/apps/${app.id}/policies`);
if (
  !policies.length ||
  policies.some(
    (policy) =>
      policy.decision !== 'allow' ||
      !policy.include?.length ||
      policy.include.some((rule) => Object.keys(rule).length !== 1 || !rule.email?.email),
  )
)
  throw new Error(
    'Access must use explicit email allow policies, without bypass or broad allow rules',
  );
if (target === 'production') {
  const policy = policies[0];
  const rule = policy?.include?.[0];
  const onlyKey = (object, key) =>
    object !== null &&
    typeof object === 'object' &&
    !Array.isArray(object) &&
    Object.keys(object).length === 1 &&
    Object.hasOwn(object, key);
  if (
    policies.length !== 1 ||
    !Array.isArray(policy.include) ||
    policy.include.length !== 1 ||
    !onlyKey(rule, 'email') ||
    !onlyKey(rule.email, 'email') ||
    rule.email.email !== allowedEmail ||
    ['require', 'exclude'].some(
      (key) => policy[key] !== undefined && (!Array.isArray(policy[key]) || policy[key].length),
    )
  )
    throw new Error('Production Access must allow only the configured owner email');
}
if (!app.allowed_idps?.length)
  throw new Error('The Access application has no explicit login provider');
console.log(
  `Cloudflare read-only preflight passed for ${target}. No deployment or DNS mutation performed.`,
);
