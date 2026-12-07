import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function testTls() {
  const folder = await mkdtemp(join(tmpdir(), 'vaultflare-fixture-'));
  const ca = join(folder, 'ca.pem');
  const key = join(folder, 'site.key');
  const cert = join(folder, 'site.pem');
  const home = join(folder, 'home');
  const nss = join(home, '.pki/nssdb');
  const run = (tool, ...args) =>
    execFileSync(tool, args, { cwd: folder, stdio: ['ignore', 'ignore', 'pipe'] });
  const clean = () => rm(folder, { recursive: true, force: true });
  try {
    run(
      'openssl',
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-sha256',
      '-days',
      '1',
      '-subj',
      '/CN=Vaultflare disposable test CA',
      '-keyout',
      'ca.key',
      '-out',
      ca,
    );
    run(
      'openssl',
      'req',
      '-new',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      'site.csr',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
    );
    run(
      'openssl',
      'x509',
      '-req',
      '-in',
      'site.csr',
      '-CA',
      ca,
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-out',
      cert,
      '-days',
      '1',
      '-sha256',
      '-copy_extensions',
      'copy',
    );
    const trust = async (database) => {
      await mkdir(database, { recursive: true });
      run('certutil', '-N', '--empty-password', '-d', `sql:${database}`);
      run(
        'certutil',
        '-A',
        '-d',
        `sql:${database}`,
        '-n',
        'Vaultflare fixture',
        '-t',
        'C,,',
        '-i',
        ca,
      );
    };
    await trust(nss);
    return { folder, home, ca, key, cert, pem: await readFile(ca), trust, clean };
  } catch (error) {
    await clean();
    throw error;
  }
}
