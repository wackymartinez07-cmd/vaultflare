import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

export async function testDisplay(run) {
  const xvfb = spawn(
    process.env.VAULTFLARE_XVFB ?? 'Xvfb',
    ['-displayfd', '1', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const done = new Promise((resolve) => xvfb.once('close', resolve));
  try {
    const display = await new Promise((resolve, reject) => {
      const lines = createInterface({ input: xvfb.stdout });
      const timeout = setTimeout(
        () => reject(new Error('The disposable virtual display did not start.')),
        4000,
      );
      xvfb.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      lines.once('line', (line) => {
        clearTimeout(timeout);
        if (/^\d+$/.test(line)) resolve(`:${line}`);
        else reject(new Error('The disposable display did not report its number.'));
      });
    });
    const input = (...args) =>
      execFileSync(process.env.VAULTFLARE_XDOTOOL ?? 'xdotool', args, {
        stdio: 'ignore',
        timeout: 5000,
        env: { ...process.env, DISPLAY: display },
      });
    const allow = async (decision = 'allow') => {
      // Chromium's tab-modal consent is native, not a Playwright page. This
      // coordinate belongs to the synthetic settings window on this X display.
      await delay(1000);
      if (decision === 'deny') input('key', 'Escape');
      else input('mousemove', '814', '270', 'click', '1');
    };
    await run({ display, allow, input });
  } finally {
    xvfb.kill('SIGTERM');
    await done;
  }
}
