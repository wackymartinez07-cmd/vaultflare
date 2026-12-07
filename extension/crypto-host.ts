import { CryptoClient } from '../src/crypto-client';
import { browser } from './browser';
import type { CryptoGlobal, CryptoOp, Label, LocalCrypto } from './crypto-contract';
import { httpsOrigin } from './origin';
import { Peer } from './port';

const globals = globalThis as CryptoGlobal;
function start(failure: () => void): LocalCrypto {
  const client = new CryptoClient(failure);
  const call = async <T>(request: CryptoOp): Promise<T> => {
    if (request.op !== 'index') return client.call<T>(request);
    const rows = await client.call<
      { id: string; version: number; entry: { name: string; username: string; url: string } }[]
    >({ op: 'decrypt', snapshot: request.snapshot });
    const labels: Label[] = rows.map(({ id, version, entry }) => ({
      id,
      version,
      name: entry.name,
      username: entry.username,
      origin: httpsOrigin(entry.url),
    }));
    return labels as T;
  };
  return { call, close: () => client.close() };
}
if (location.href === browser.runtime.getURL('offscreen.html')) {
  const host = start(() => peer.close());
  const peer = new Peer(
    browser.runtime.connect({ name: 'crypto-host' }),
    (request) => host.call(request as CryptoOp),
    host.close,
  );
} else if (!browser.offscreen) {
  globals.vaultflareCrypto = start;
}
