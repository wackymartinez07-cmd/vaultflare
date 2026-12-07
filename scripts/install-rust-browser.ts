import { installRustBrowser, RUST_BROWSER_RELEASE } from './rust-browser.ts';

try {
  const archive = await installRustBrowser();
  console.log(`Verified Obscura ${RUST_BROWSER_RELEASE.version} archive: ${archive}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
