import { spawn } from 'node:child_process';
import { testTls } from './extension-tls.mjs';

const tls = await testTls();
const firefox = `${tls.folder}/firefox-profile`;
await tls.trust(firefox);
const child = spawn(process.execPath, ['scripts/browser-server.mjs'], {
  env: { ...process.env, VAULTFLARE_FIXTURE_KEY: tls.key, VAULTFLARE_FIXTURE_CERT: tls.cert },
  stdio: 'inherit',
});
console.log(
  `Disposable Chromium HOME: ${tls.home}\nDisposable Firefox profile: ${firefox}\nTemporary CA: ${tls.ca}\nVault: https://127.0.0.1:44990\nSites: https://127.0.0.1:4191 and https://127.0.0.1:4192`,
);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill('SIGTERM'));
child.once('exit', async (code) => {
  await tls.clean();
  process.exitCode = code ?? 1;
});
