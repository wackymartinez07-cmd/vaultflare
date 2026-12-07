import { installLightpandaBrowser, LIGHTPANDA_RELEASE } from './lightpanda-browser.ts';

try {
  const asset = await installLightpandaBrowser();
  console.log(`Verified Lightpanda ${LIGHTPANDA_RELEASE.version} asset: ${asset}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
