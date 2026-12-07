import {
  metadataSchema,
  sessionSchema,
  snapshotSchema,
  type Metadata,
  type Session,
  type Snapshot,
} from '../shared/protocol';
import { ApiError } from '../src/api';
import { browser, hostGrant, type Port, type Tab } from './browser';
import { hostnamePattern, httpsOrigin } from './origin';
import { Peer } from './port';
import type { z } from 'zod';
import type { mutateSchema } from '../shared/protocol';

export type Mutation = z.infer<typeof mutateSchema>;
export type VaultConnection = {
  bootstrap(): Promise<Session>;
  metadata(session: Session): Promise<Metadata | null>;
  snapshot(session: Session, vaultId: string): Promise<Snapshot>;
  putItem(session: Session, id: string, input: Mutation): Promise<void>;
};
const connecting = new Map<number, (port: Port) => void>();
export function connectTransport(port: Port) {
  const source = port.sender;
  const join =
    source?.id === browser.runtime.id &&
    source.frameId === 0 &&
    !source.tab?.incognito &&
    source.tab?.id !== undefined &&
    connecting.get(source.tab.id);
  if (join) join(port);
  else port.disconnect();
}

function deadline<T>(
  promise: Promise<T>,
  timeout: number,
  message: string,
  failure: Promise<never>,
): Promise<T> {
  const { promise: expires, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(message)), timeout);
  return Promise.race([promise, failure, expires]).finally(() => clearTimeout(timer));
}

export async function withVault<T>(
  origin: string,
  operation: (connection: VaultConnection) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new Error('Vault locked.');
  if (!(await browser.permissions.contains(hostGrant(hostnamePattern(origin)))))
    throw new Error('Confirm the vault host permission in Settings.');
  const url = origin + '/';
  const tab = await browser.tabs.create({ url, active: false });
  if (tab.id === undefined || tab.incognito)
    throw new Error('Could not open a private transport to the vault.');
  const id = tab.id;
  const arrival = Promise.withResolvers<Peer>();
  const loaded = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<never>();
  void failure.promise.catch(() => {});
  let peer: Peer | undefined;
  let bound = false;
  let adopted = false;
  let gone = false;
  let aborted = false;
  let sawLoading = tab.status === 'loading' || tab.pendingUrl === url;
  function loadedDocument(current: Tab, completionEvent = false) {
    if (current.status !== 'complete' || current.pendingUrl || current.url === 'about:blank')
      return;
    // Gecko can return a complete but not-yet-navigated tab from tabs.create.
    if (current.url || (sawLoading && completionEvent)) loaded.resolve();
  }
  function fail(error: Error) {
    aborted = true;
    failure.reject(error);
    peer?.close();
  }
  function stop() {
    fail(new Error('Vault locked.'));
  }
  function updates(tabId: number, change: Partial<Tab>, current: Tab) {
    if (id !== tabId) return;
    if (bound && (change.url !== undefined || change.status === 'loading')) {
      fail(new Error('The vault transport navigated.'));
    } else if (!bound) {
      if (change.status === 'loading') sawLoading = true;
      if (change.status === 'complete' || change.url !== undefined)
        loadedDocument(current, change.status === 'complete');
    }
  }
  function activation(active: { tabId: number }) {
    if (active.tabId !== id) return;
    adopted = true;
    fail(new Error('The vault transport tab was opened. Try the operation again.'));
  }
  function removed(tabId: number) {
    if (tabId !== id) return;
    gone = true;
    fail(new Error('The vault transport tab closed.'));
  }
  browser.tabs.onUpdated.addListener(updates);
  browser.tabs.onActivated.addListener(activation);
  browser.tabs.onRemoved.addListener(removed);
  signal?.addEventListener('abort', stop, { once: true });
  async function check() {
    if (aborted || signal?.aborted) throw new Error('The vault transport is no longer active.');
    const current = await browser.tabs.get(id);
    if (current.active) activation({ tabId: id });
    if (
      aborted ||
      current.incognito ||
      current.pendingUrl ||
      current.status !== 'complete' ||
      current.url !== url
    )
      throw new Error('The vault transport document changed.');
  }
  try {
    if (signal?.aborted) stop();
    const initial = await browser.tabs.get(id);
    if (initial.active) activation({ tabId: id });
    if (initial.status === 'loading') sawLoading = true;
    loadedDocument(initial);
    await deadline(
      loaded.promise,
      15_000,
      'The vault did not load. Check the connection and try again.',
      failure.promise,
    );
    const current = await browser.tabs.get(id);
    if (current.url !== url) {
      const actual = httpsOrigin(current.url);
      if (
        !current.url ||
        (actual &&
          (actual !== origin || new URL(current.url).pathname.startsWith('/cdn-cgi/access/')))
      )
        throw new ApiError(401, 'Sign in to Vaultflare.');
      throw new Error('The vault did not load at the configured origin.');
    }
    await check();
    connecting.set(id, (port) => {
      if (
        peer ||
        aborted ||
        port.sender?.url !== url ||
        (port.sender.documentLifecycle && port.sender.documentLifecycle !== 'active')
      ) {
        port.disconnect();
        return;
      }
      peer = new Peer(port, undefined, () =>
        fail(new Error('The vault transport connection closed.')),
      );
      arrival.resolve(peer);
    });
    bound = true;
    const [result] = await browser.scripting.executeScript({
      target: { tabId: id, frameIds: [0] },
      files: ['transport.js'],
    });
    const endpoint = await deadline(
      arrival.promise,
      5_000,
      'The vault did not open its secure transport.',
      failure.promise,
    );
    if (
      !result ||
      result.frameId !== 0 ||
      (result.documentId && result.documentId !== endpoint.port.sender?.documentId)
    )
      throw new Error('The vault transport document could not be verified.');
    const call = async (value: unknown) => {
      await check();
      const received = await endpoint.call(value);
      await check();
      return received;
    };
    return await Promise.race([
      operation({
        bootstrap: async () => sessionSchema.parse(await call({ op: 'bootstrap' })),
        metadata: async (session) =>
          metadataSchema.nullable().parse(await call({ op: 'metadata', session })),
        snapshot: async (session, vaultId) =>
          snapshotSchema.parse(await call({ op: 'snapshot', session, vaultId })),
        putItem: async (session, itemId, input) => {
          await call({ op: 'putItem', session, id: itemId, input });
        },
      }),
      failure.promise,
    ]);
  } finally {
    connecting.delete(id);
    peer?.close();
    signal?.removeEventListener('abort', stop);
    try {
      if (!adopted && !gone && !(await browser.tabs.get(id)).active && !adopted)
        await browser.tabs.remove(id);
    } catch {
      /* The owned tab was independently closed. */
    }
    browser.tabs.onUpdated.removeListener(updates);
    browser.tabs.onActivated.removeListener(activation);
    browser.tabs.onRemoved.removeListener(removed);
  }
}
