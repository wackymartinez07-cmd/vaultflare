# Manual deployment

Vaultflare is experimental and has not undergone independent security review. Start with a separate staging deployment and synthetic data. GitHub Actions does not deploy it or hold cloud credentials.

## Prepare your environment

1. Use Node.js 24+, the lockfile-pinned Wrangler, and a Cloudflare account with Workers, D1, Access, and an active DNS zone for your chosen custom hostname.
2. Before exposing the Worker, configure a self-hosted Access application covering the entire hostname, including static assets and all API paths. Use an explicit sign-in provider and allow only intended email identities. Do not configure bypass or overlapping wildcard/path policies. For production, the preflight requires exactly one owner email, one allow policy, no require/exclude rules, and an explicit provider. Prefer an identity provider with MFA.
3. Create a separate D1 database for each environment. Match the name from [the template](../wrangler.jsonc), such as `vaultflare-staging`, and retain its UUID. Never point a staging run at production storage.
4. Set the values below in your deployment shell using your secret manager. Do not commit the values, place them in command history, or run the commands with shell tracing enabled.

| Variable                          | Value                                                                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_ACCOUNT_ID`           | Intended account ID                                                                                                                         |
| `CLOUDFLARE_API_TOKEN`            | Scoped API token for the intended account and zone; grant only the reads checked by the preflight and the Worker/D1 mutations you authorize |
| `VAULTFLARE_APP_ORIGIN`           | Exact HTTPS origin of your custom hostname, without a path or port                                                                          |
| `VAULTFLARE_ACCESS_ISSUER`        | Your Access team's HTTPS issuer under `cloudflareaccess.com`                                                                                |
| `VAULTFLARE_ACCESS_AUDIENCE`      | The Access application's 64-character lowercase hex AUD tag                                                                                 |
| `VAULTFLARE_D1_DATABASE_ID`       | UUID of the matching D1 database                                                                                                            |
| `VAULTFLARE_ACCESS_ALLOWED_EMAIL` | Production only: exact owner identity from the Access policy; keep it out of source and logs                                                |

## Build, validate, and deploy staging

Use a reviewed revision. The first block writes deployment configuration locally and performs read-only Cloudflare checks. It does not deploy:

```sh
npm ci --ignore-scripts --include=dev --include=optional
node scripts/check-toolchain.ts
npm run build
npm run security
node scripts/check-config.mjs staging --write
npx --no-install wrangler deploy --dry-run --config build/deploy-staging.json
node scripts/check-cloudflare.mjs staging
```

Ensure the configuration refers to the intended hostname and database. Keep `workers_dev` and preview URLs disabled and keep Worker-first asset routing enabled. Review pending migrations and take an encrypted backup before applying them to existing data. Only an authorized operator should run the next commands, which change remote state:

```sh
npx --no-install wrangler d1 migrations apply DB --remote --config build/deploy-staging.json
npx --no-install wrangler deploy --config build/deploy-staging.json
```

## Verify and recover

Follow the [readiness checklist](production-checklist.md) on staging. Test unauthenticated access to assets and API at the custom hostname and check for alternate routes. Verify the intended identity can sign in, create and unlock a vault, sync an encrypted test entry, and restore an encrypted backup into a fresh test vault. Record the tested commit and deployment and migration IDs internally, not in public issues or CI logs.

Do not promote an untested build. For a separately approved production deployment, use separate resources and credentials, use `production` for both validation scripts, and use `build/deploy-production.json` in all Wrangler commands. Do not assume a Worker rollback undoes D1 migrations. Rehearse a compatible rollback, or restore from an independent backup if needed; restoring an older database can lose later writes. No host, runtime, or billing guarantee follows from the source checks.
