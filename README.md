# Vaultflare

Vaultflare is an **experimental, self-hosted password vault** for Cloudflare Workers, D1, and Access. This repository provides source code, not a hosted service. Vaultflare has not undergone an independent security review. Use synthetic data only; do not rely on it as the sole copy of real credentials.

The web app encrypts vault entries in the browser before sending them to D1. Cloudflare Access controls sign-in separately from the master password. The optional desktop browser extension starts without a vault URL or access to any host. It only connects after you enter your own HTTPS origin and grant permission.

## Try it locally

Use Node.js 24 or later. The loopback fixture keeps its database in memory and supplies a synthetic identity; it is not a login service and must never be deployed.

```sh
npm ci --ignore-scripts --include=dev --include=optional
node scripts/check-toolchain.ts
npm run build
node scripts/browser-server.mjs
```

Open <http://127.0.0.1:4173> and create a vault with a throwaway password. Stopping the fixture discards its data. The browser extension requires HTTPS; the HTTP fixture is for the web app only.

## Self-host

Use the [manual deployment guide](docs/deployment.md) for an isolated staging instance. GitHub Actions runs validation only. It does not hold deployment credentials or publish artifacts. See the [browser extension guide](docs/browser-extension.md) to build and connect an extension to your deployment.

Save the recovery key separately from your encrypted backups and rehearse restoring into a fresh test vault. Losing both the master password and recovery key makes the data unrecoverable. Changing your master password does not revoke old backup credentials or a stolen vault key.

## Security and licensing

Read the [threat model](docs/threat-model.md) and [security architecture](docs/security.md) before using or operating the software. Report suspected vulnerabilities using the [security policy](SECURITY.md).

Source is available under the [MIT license](LICENSE). [License and attribution notices](public/LICENSES.txt) accompany the built web assets and extension archives. The npm package is marked private to prevent accidental registry publication.
