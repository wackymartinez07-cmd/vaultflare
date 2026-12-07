# Vaultflare

<img src="public/icon.svg" alt="" width="64" height="64" align="right" />

[![Checks](https://github.com/wackymartinez07-cmd/vaultflare/actions/workflows/checks.yml/badge.svg?branch=main)](https://github.com/wackymartinez07-cmd/vaultflare/actions/workflows/checks.yml)

**An open-source password manager for your own Cloudflare deployment.**

Vaultflare gives you a web vault on your own hostname and an optional desktop browser extension. Your browser encrypts vault entries before they sync to storage. Signing in through Cloudflare Access and unlocking the vault with your master password are separate steps.

**Experimental:** Vaultflare has not undergone an independent security review. Use synthetic data only. This repository provides source code, not a hosted service.

## What you can do

- **Manage logins in the web vault.** Generate passwords, search saved entries, and organize them with folders and favorites.
- **Take encrypted backups.** Export a vault, restore it into a fresh test vault, and keep the recovery key separately. If you lose both the master password and recovery key, the data is unrecoverable.
- **Fill logins from the desktop extension.** Build it for Chromium or Firefox, connect it to your own HTTPS vault, and choose which sites can show login suggestions or offer to save. The extension has no default server and never submits forms.

## Try it locally

You'll need Git and Node.js 24 or later. The local demo does not require a Cloudflare account.

```sh
git clone https://github.com/wackymartinez07-cmd/vaultflare.git
cd vaultflare
npm ci --ignore-scripts --include=dev --include=optional
node scripts/check-toolchain.ts
npm run build
node scripts/browser-server.mjs
```

Open <http://127.0.0.1:4173>, create a vault with a throwaway password, and add a test login. The demo uses a synthetic identity and an in-memory database. Stopping it discards its data. Do not deploy this fixture.

## Self-host

Vaultflare uses Cloudflare Workers to serve the app and API, D1 to store ciphertext and metadata, and Access to control who can sign in. Start on a separate test hostname using the [manual deployment guide](docs/deployment.md). For the optional extension, see [build and connect](docs/browser-extension.md). The extension is built locally, is not available from a browser store, and requires an HTTPS vault.

## Contribute

Bug reports, documentation fixes, and pull requests are welcome. Use [GitHub Issues](https://github.com/wackymartinez07-cmd/vaultflare/issues) for ordinary bugs and feature requests. Include the version or commit, what you expected, and how to reproduce the issue with synthetic data. For security issues, follow the private reporting process below.

After installing dependencies, run these checks before opening a pull request:

```sh
npm run typecheck
npm run lint
npm run format:check
npm run test:unit
```

GitHub Actions also checks the crypto and API, builds the project, and exercises it in browsers. CI does not deploy or publish packages.

## Security and licensing

Read the [threat model](docs/threat-model.md) and [security architecture](docs/security.md) before evaluating a deployment. Browser-side encryption does not protect an unlocked vault from compromised client code. Report suspected vulnerabilities privately using the [security policy](SECURITY.md), not a public issue.

Vaultflare is released under the [MIT license](LICENSE). [Third-party notices](public/LICENSES.txt) accompany the web build and extension packages.
