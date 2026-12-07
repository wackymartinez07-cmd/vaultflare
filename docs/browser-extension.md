# Vaultflare desktop browser extension

The standalone Chromium and Firefox packages start without a vault origin or any mandatory site access. Use them with a vault you operate. The Firefox package has its own stable extension ID; it is not an update to any other edition.

## Build locally

Use Node.js 24+ and the system `zip` and `unzip` tools.

```sh
npm ci --ignore-scripts --include=dev --include=optional
npm run build:extension
npm run check:extension
```

This produces a Chromium ZIP, a Firefox XPI, and `SHA256SUMS` under `build/extensions/`. Extract the Chromium ZIP and load the unpacked directory in extension developer mode. The Firefox package is unsigned; use a temporary add-on for local testing rather than weakening browser signing requirements. Neither archive is a store release.

## Connect, unlock, and fill

1. Open extension Settings. Enter your vault's bare HTTPS origin, such as `https://vault.example.com`. Do not include a path, credentials, query, or fragment.
2. Select **Confirm vault origin** and approve the browser's host permission. If you deny permission, the prior connection, if any, stays unchanged.
3. Sign in to your Access-protected vault, then unlock in the toolbar with your vault credential. To change deployments, confirm the new origin. Switching locks the extension. Revoking the configured host's permission locks it and prevents new sign-in and unlock actions until you grant permission again.

Toolbar fill requires an explicit choice. Inline suggestions and save offers are independent options for each HTTPS origin. The extension does not submit forms. Browser permission grants are scoped by hostname; the extension checks the exact origin, including a non-default port, before releasing a credential. Consent for another site is not discarded merely because the vault connection changes.

The extension is desktop-only, excludes private windows, and does not run a global content script. An authorized, compromised page can read values you choose to fill. See the [threat model](threat-model.md).

## Validation scope

The hosted CI smoke uses a disposable Chromium profile and loopback fixtures. The Firefox check verifies the XPI contents and manifest; it does not run Firefox.
