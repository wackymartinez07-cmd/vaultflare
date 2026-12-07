# Vaultflare

<img src="public/icon.svg" alt="" width="64" height="64" align="right" />

[![Checks](https://github.com/wackymartinez07-cmd/vaultflare/actions/workflows/checks.yml/badge.svg?branch=main)](https://github.com/wackymartinez07-cmd/vaultflare/actions/workflows/checks.yml)

**An open-source password manager for your own Cloudflare deployment.**

Vaultflare gives you a web vault on your own hostname and an optional desktop browser extension. Your browser encrypts vault entries before they sync to storage. Signing in through Cloudflare Access and unlocking the vault with your master password are separate steps.

**Experimental:** Vaultflare has not undergone an independent security review. Use synthetic data only. This repository provides source code, not a hosted service.

![Vaultflare web vault with four example logins, folders and favorites, and a masked password in the selected entry](docs/screenshots/web-vault.png)

_The web vault, populated with synthetic data._

## What you can do

- **Manage logins in the web vault.** Generate passwords, search saved entries, and organize them with folders and favorites.
- **Take encrypted backups.** Export a vault, restore it into a fresh test vault, and keep the recovery key separately. If you lose both the master password and recovery key, the data is unrecoverable.
- **Fill logins from the [desktop browser extension](#browser-extensions).** Connect it to your own HTTPS vault and choose which sites can show suggestions or offer to save. The extension has no default server and never submits forms.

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

Vaultflare uses Cloudflare Workers to serve the app and API, D1 to store ciphertext and metadata, and Access to control who can sign in. Start on a separate test hostname using the [manual deployment guide](docs/deployment.md).

## Browser extensions

Build the extensions from this repository. They are not available from a browser store. You need a desktop browser and your own HTTPS Vaultflare deployment; the local HTTP demo above cannot be used with the extension.

### Build and install

After installing dependencies, make sure `zip` and `unzip` are available, then run:

```sh
npm run build:extension
npm run check:extension
```

The packages are in `build/extensions/`:

- **Chrome / Chromium:** Open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked**. Select `build/extensions/chromium/` (or extract `vaultflare-chromium.zip` and select the folder containing `manifest.json`). Open Vaultflare from the browser's extensions menu or pin it to the toolbar.
- **Firefox:** Open `about:debugging`, select **This Firefox → Load Temporary Add-on**, and choose `build/extensions/vaultflare-firefox.xpi`. It's unsigned and loads only for the current Firefox session. Firefox packaging is checked in CI; Firefox runtime is not.

### Connect and fill a login

1. Open Vaultflare from the browser toolbar and click **Settings**. Enter your vault's HTTPS origin, such as `https://vault.example.com`. Do not include a path, credentials, query, or fragment.
2. Click **Confirm vault origin** and approve the browser's permission request for that host. Click **Sign in to Vaultflare** to complete Cloudflare Access sign-in.
3. Open an HTTPS sign-in page with a matching saved login. Open the extension from the toolbar, enter your master password to unlock it, then select **Fill** next to the login. Vaultflare fills the fields without submitting the form.
4. To enable more on that site, turn on **Inline suggestions on this site** or **Offer to save on this site** from the popup. These permissions are separate and optional.

![Vaultflare extension settings with the example HTTPS origin and the Confirm vault origin button](docs/screenshots/extension-settings.png)

See the [extension guide](docs/browser-extension.md) for permission, switching, and revocation details.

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
