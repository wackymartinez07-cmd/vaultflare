import { ApiError, VaultChangedError } from '../src/api';
import type { Port } from './browser';

export function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
export class Disconnected extends Error {
  constructor() {
    super('The connection closed. Try again from the current document.');
  }
}
export class Peer {
  private next = 0;
  private waiting = new Map<number, { finish: (error: unknown, value?: unknown) => void }>();
  alive = true;
  constructor(
    readonly port: Port,
    private readonly receive?: (request: unknown) => unknown | Promise<unknown>,
    private readonly disconnected?: () => void,
  ) {
    port.onDisconnect.addListener(this.end);
    port.onMessage.addListener(this.message);
  }
  private end = () => {
    if (!this.alive) return;
    this.alive = false;
    this.port.onMessage.removeListener(this.message);
    this.port.onDisconnect.removeListener(this.end);
    for (const waiter of this.waiting.values()) waiter.finish(new Disconnected());
    this.disconnected?.();
  };
  close() {
    if (!this.alive) return;
    this.end();
    this.port.disconnect();
  }
  private message = async (wire: unknown) => {
    const msg = object(wire);
    if (!msg || !Number.isSafeInteger(msg.id) || !this.alive) return;
    const id = msg.id as number;
    if (msg.type === 'response') {
      const pending = this.waiting.get(id);
      if (!pending) return;
      const e = object(msg.error);
      pending.finish(
        e
          ? typeof e.status === 'number'
            ? new ApiError(e.status, String(e.message))
            : e.changed
              ? new VaultChangedError()
              : new Error(String(e.message))
          : null,
        msg.value,
      );
    } else if (msg.type === 'request' && this.receive) {
      let response: unknown;
      try {
        response = { value: (await this.receive(msg.value)) ?? null };
      } catch (error) {
        response = {
          error: {
            message: error instanceof Error ? error.message : 'The operation failed.',
            ...(error instanceof ApiError ? { status: error.status } : {}),
            ...(error instanceof VaultChangedError ? { changed: true } : {}),
          },
        };
      }
      if (this.alive) {
        try {
          this.port.postMessage({ type: 'response', id, ...object(response) });
        } catch {
          this.close();
        }
      }
    }
  };
  call<T>(value: unknown, timeout = 20_000): Promise<T> {
    if (!this.alive) return Promise.reject(new Disconnected());
    const id = ++this.next;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const timer = setTimeout(
      () => finish(new Error('The operation timed out. Its outcome is not confirmed.')),
      timeout,
    );
    const finish = (error: unknown, result?: unknown) => {
      clearTimeout(timer);
      this.waiting.delete(id);
      if (error) reject(error);
      else resolve(result as T);
    };
    this.waiting.set(id, { finish });
    try {
      this.port.postMessage({ type: 'request', id, value });
    } catch (error) {
      finish(error);
    }
    return promise;
  }
}
