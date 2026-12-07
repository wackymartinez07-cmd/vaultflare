import type { CryptoRequest } from './crypto.worker';
import workerUrl from './crypto.worker.ts?worker&url';

const STARTUP_TIMEOUT_MS = 30_000;
const STARTUP_PROBE_INTERVAL_MS = 1_000;
// Some operations perform several Argon2 derivations or process a large backup.
const OPERATION_TIMEOUT_MS = 2 * 60_000;
const STARTUP_ERROR =
  'Unable to start the cryptographic worker. Check module worker support, the secure context, and the browser security policy, then try again.';
const COMMUNICATION_ERROR =
  'Cryptographic worker communication failed. The vault was locked; try again in a supported browser.';
const WORKER_ERROR =
  'Cryptographic worker failed. Check WebAssembly and Web Crypto support, then try unlocking again.';

function schedule(delay: number, callback: () => void) {
  const timer = setTimeout(callback, delay);
  return () => clearTimeout(timer);
}

export class CryptoClient {
  private readonly worker: Worker;
  private nextId = 0;
  private closed = false;
  private ready = false;
  private cancelStartupTimer: (() => void) | undefined;
  private cancelProbeTimer: (() => void) | undefined;
  private cancelOperationTimer: (() => void) | undefined;
  private activeId: number | undefined;
  private pending = new Map<
    number,
    {
      request?: CryptoRequest;
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }
  >();
  constructor(private readonly onFatal?: (error: Error) => void) {
    try {
      this.worker = new Worker(workerUrl, { type: 'module' });
    } catch {
      throw new Error(STARTUP_ERROR);
    }
    this.worker.onmessage = (
      event: MessageEvent<
        { id: number; result?: unknown; error?: string } | { fatal: true } | { ready: true }
      >,
    ) => {
      if (this.closed) return;
      if (!event.data || typeof event.data !== 'object') {
        this.handleFatal(new Error(COMMUNICATION_ERROR));
        return;
      }
      if ('fatal' in event.data) {
        this.handleFatal(new Error(WORKER_ERROR));
        return;
      }
      if ('ready' in event.data) {
        if (event.data.ready !== true || Object.keys(event.data).length !== 1) {
          this.handleFatal(new Error(COMMUNICATION_ERROR));
          return;
        }
        // Several probes may have been queued before the first response arrived.
        if (this.ready) return;
        this.ready = true;
        this.cancelStartupTimer?.();
        this.cancelProbeTimer?.();
        this.cancelStartupTimer = undefined;
        this.cancelProbeTimer = undefined;
        for (const id of this.pending.keys()) this.dispatch(id);
        this.updateOperationTimer();
        return;
      }
      if (!this.ready || !Number.isSafeInteger(event.data.id)) {
        this.handleFatal(new Error(COMMUNICATION_ERROR));
        return;
      }
      const hasResult = Object.prototype.hasOwnProperty.call(event.data, 'result');
      const hasError = Object.prototype.hasOwnProperty.call(event.data, 'error');
      if (
        hasResult === hasError ||
        (hasError && (typeof event.data.error !== 'string' || !event.data.error))
      ) {
        this.handleFatal(new Error(COMMUNICATION_ERROR));
        return;
      }
      const task = this.pending.get(event.data.id);
      if (!task) {
        this.handleFatal(new Error(COMMUNICATION_ERROR));
        return;
      }
      this.pending.delete(event.data.id);
      this.updateOperationTimer();
      if (hasError) task.reject(new Error(event.data.error));
      else task.resolve(event.data.result);
    };
    this.worker.onerror = () =>
      this.handleFatal(new Error(this.ready ? WORKER_ERROR : STARTUP_ERROR));
    this.worker.onmessageerror = () => this.handleFatal(new Error(COMMUNICATION_ERROR));
    this.cancelStartupTimer = schedule(STARTUP_TIMEOUT_MS, () =>
      this.handleFatal(
        new Error(
          'Cryptographic worker did not become ready within 30 seconds. Check module worker support, the secure context, and the browser security policy, then try again.',
        ),
      ),
    );
    try {
      // Install listeners before probing; defer cryptographic requests until the worker responds.
      this.worker.postMessage({ type: 'ping' });
    } catch {
      const error = new Error(STARTUP_ERROR);
      this.dispose(error);
      throw error;
    }
    if (!this.ready && !this.closed) this.scheduleProbe();
  }
  private scheduleProbe() {
    this.cancelProbeTimer = schedule(STARTUP_PROBE_INTERVAL_MS, () => {
      if (this.closed || this.ready) return;
      try {
        this.worker.postMessage({ type: 'ping' });
      } catch {
        this.handleFatal(new Error(STARTUP_ERROR));
        return;
      }
      this.scheduleProbe();
    });
  }
  private updateOperationTimer() {
    const next = this.ready ? this.pending.keys().next().value : undefined;
    if (this.activeId === next) return;
    this.cancelOperationTimer?.();
    this.activeId = next;
    this.cancelOperationTimer =
      next === undefined
        ? undefined
        : schedule(OPERATION_TIMEOUT_MS, () =>
            this.handleFatal(
              new Error(
                'Cryptographic worker did not finish within 2 minutes. Check WebAssembly and Web Crypto support, available memory, and browser security settings, then try again.',
              ),
            ),
          );
  }
  private handleFatal(error: Error) {
    if (this.closed) return;
    try {
      this.dispose(error);
    } finally {
      this.onFatal?.(error);
    }
  }
  private dispatch(id: number) {
    const task = this.pending.get(id);
    if (!task?.request) return;
    const request = task.request;
    task.request = undefined;
    try {
      this.worker.postMessage({ id, request });
    } catch {
      this.pending.delete(id);
      task.reject(new Error('Unable to send cryptographic request.'));
    }
  }
  call<T>(request: CryptoRequest): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Vault locked'));
    let queuedRequest = request;
    if (!this.ready) {
      if (typeof globalThis.structuredClone !== 'function') {
        return Promise.reject(
          new Error(
            'This browser cannot safely queue cryptographic requests. Update your browser.',
          ),
        );
      }
      try {
        // postMessage normally snapshots inputs immediately, even while the worker is starting.
        queuedRequest = globalThis.structuredClone(request);
      } catch {
        return Promise.reject(new Error('Unable to send cryptographic request.'));
      }
    }
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, {
        request: queuedRequest,
        resolve: (value) => resolve(value as T),
        reject,
      });
      if (this.ready) {
        this.dispatch(id);
        this.updateOperationTimer();
      }
    });
  }
  private dispose(error: Error) {
    if (this.closed) return;
    this.closed = true;
    this.cancelStartupTimer?.();
    this.cancelProbeTimer?.();
    this.cancelOperationTimer?.();
    this.cancelStartupTimer = undefined;
    this.cancelProbeTimer = undefined;
    this.cancelOperationTimer = undefined;
    this.activeId = undefined;
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.onmessageerror = null;
    try {
      // Non-extractable CryptoKeys have no destroy method; terminating discards the worker.
      this.worker.terminate();
    } catch {
      // Still settle every caller if the host cannot terminate the worker.
    } finally {
      for (const task of this.pending.values()) task.reject(error);
      this.pending.clear();
    }
  }
  close() {
    this.dispose(new Error('Vault locked'));
  }
}
