import { browser, type Port } from './browser';
import type { CryptoGlobal, LocalCrypto } from './crypto-contract';
import { Peer } from './port';

const offscreenUrl = () => browser.runtime.getURL('offscreen.html');
let accept: ((port: Port) => void) | undefined;
let teardown: Promise<void> = Promise.resolve();
export function connectCryptoHost(port: Port) {
  const source = port.sender;
  if (accept && source?.id === browser.runtime.id && !source.tab && source.url === offscreenUrl())
    accept(port);
  else port.disconnect();
}
export async function openCrypto(failure: () => void, signal: AbortSignal): Promise<LocalCrypto> {
  if (!browser.offscreen) {
    const start = (globalThis as CryptoGlobal).vaultflareCrypto;
    if (!start || signal.aborted)
      throw new Error('The Vaultflare cryptographic host is unavailable.');
    return start(failure);
  }
  const offscreen = browser.offscreen;
  const contexts = () =>
    browser.runtime.getContexts!({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl()],
    });
  await teardown;
  if ((await contexts()).length) await offscreen.closeDocument();
  if (signal.aborted) throw new Error('Vault locked.');
  const { promise, resolve, reject } = Promise.withResolvers<Peer>();
  void promise.catch(() => {});
  let peer: Peer | undefined;
  let stopped = false;
  const stop = () => reject(new Error('Vault locked.'));
  const timer = setTimeout(
    () => reject(new Error('The cryptographic host did not respond.')),
    10_000,
  );
  signal.addEventListener('abort', stop, { once: true });
  accept = (port) => {
    if (peer || stopped) {
      port.disconnect();
      return;
    }
    peer = new Peer(port, undefined, () => {
      if (!stopped) failure();
    });
    resolve(peer);
  };
  function close() {
    if (stopped) return;
    stopped = true;
    peer?.close();
    teardown = offscreen.closeDocument().catch(() => {});
  }
  try {
    await offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS'],
      justification:
        'Host the packaged Vaultflare cryptography worker while the vault is unlocked.',
    });
    const active = await promise;
    const documents = await contexts();
    // Chromium omits documentId from offscreen port senders. The exact URL,
    // absence of a tab, and unique OFFSCREEN_DOCUMENT still authenticate it.
    const senderDocument = active.port.sender?.documentId;
    if (
      signal.aborted ||
      !active.alive ||
      documents.length !== 1 ||
      (senderDocument && documents[0].documentId !== senderDocument)
    )
      throw new Error('The cryptographic host could not be verified.');
    return { call: (request) => active.call(request, 120_000), close };
  } catch (error) {
    close();
    throw error;
  } finally {
    accept = undefined;
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}
