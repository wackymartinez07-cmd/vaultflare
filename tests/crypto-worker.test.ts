import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { CryptoClient } from '../src/crypto-client';
import expectedWorkerUrl from '../src/crypto.worker.ts?worker&url';
import type { CryptoRequest } from '../src/crypto.worker';

const PROBE_INTERVAL_MS = 1_000;
const STARTUP_TIMEOUT_MS = 30_000;
// The worker serializes crypto jobs, so this is a budget for the oldest job, not the whole queue.
const OPERATION_TIMEOUT_MS = 120_000;

type PostedRequest = { id: number; request: CryptoRequest };

function isPostedRequest(message: unknown): message is PostedRequest {
  return typeof message === 'object' && message !== null && 'id' in message && 'request' in message;
}

function isProbe(message: unknown): boolean {
  return (
    typeof message === 'object' && message !== null && 'type' in message && message.type === 'ping'
  );
}

class FakeWorker {
  static instances: FakeWorker[] = [];
  static constructorFails = false;
  static initialSendHook: ((message: unknown) => void) | undefined;

  readonly url: string | URL;
  readonly options: WorkerOptions | undefined;
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  sendHook = FakeWorker.initialSendHook;
  readonly postMessage = vi.fn((message: unknown) => this.sendHook?.(message));
  readonly terminate = vi.fn();

  constructor(url: string | URL, options?: WorkerOptions) {
    if (FakeWorker.constructorFails) throw new Error('Worker constructor failed');
    this.url = url;
    this.options = options;
    FakeWorker.instances.push(this);
  }

  requests(): PostedRequest[] {
    return this.postMessage.mock.calls.map(([message]) => message).filter(isPostedRequest);
  }

  probes(): unknown[] {
    return this.postMessage.mock.calls.map(([message]) => message).filter(isProbe);
  }

  message(data: unknown) {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }

  error() {
    this.onerror?.({ message: 'worker failed', preventDefault: () => {} } as ErrorEvent);
  }

  messageError() {
    this.onmessageerror?.({ data: undefined } as MessageEvent<unknown>);
  }
}

function request(label: string): CryptoRequest {
  return { op: 'initialize', vaultId: `vault-${label}`, password: `password-${label}` };
}

type Observation = {
  fulfilled: Mock<(value: unknown) => void>;
  rejected: Mock<(reason: unknown) => void>;
};
type FatalSpy = Mock<(error?: Error) => void>;

// Attach both observers immediately. Never await an unproven pending promise: a regression
// should fail an assertion under fake time rather than hang the test or reject unobserved.
function observe(promise: Promise<unknown>): Observation {
  const fulfilled = vi.fn<(value: unknown) => void>();
  const rejected = vi.fn<(reason: unknown) => void>();
  void promise.then(fulfilled, rejected);
  return { fulfilled, rejected };
}

function fatalSpy(): FatalSpy {
  return vi.fn<(error?: Error) => void>();
}

async function flushMicrotasks() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function expectPending(observation: Observation) {
  expect(observation.fulfilled).not.toHaveBeenCalled();
  expect(observation.rejected).not.toHaveBeenCalled();
}

function expectResolved(observation: Observation, value: unknown) {
  expect(observation.rejected).not.toHaveBeenCalled();
  expect(observation.fulfilled).toHaveBeenCalledTimes(1);
  expect(observation.fulfilled).toHaveBeenCalledWith(value);
}

function expectRejected(observation: Observation, message?: string) {
  expect(observation.fulfilled).not.toHaveBeenCalled();
  expect(observation.rejected).toHaveBeenCalledTimes(1);
  const reason = observation.rejected.mock.calls[0][0];
  expect(reason).toBeInstanceOf(Error);
  if (message !== undefined) expect((reason as Error).message).toBe(message);
}

// Saved handlers emulate browser events already queued when the client detaches handlers.
function captureLateEvents(worker: FakeWorker) {
  const { onmessage, onerror, onmessageerror } = worker;
  return () => {
    onmessage?.({ data: { ready: true } } as MessageEvent<unknown>);
    onmessage?.({ data: { id: 1, result: 'late result' } } as MessageEvent<unknown>);
    onmessage?.({ data: { fatal: true } } as MessageEvent<unknown>);
    onerror?.({ message: 'late error', preventDefault: () => {} } as ErrorEvent);
    onmessageerror?.({ data: undefined } as MessageEvent<unknown>);
  };
}

const clients: CryptoClient[] = [];

function createClient() {
  const onFatal = fatalSpy();
  const client = new CryptoClient(onFatal);
  clients.push(client);
  const worker = FakeWorker.instances.at(-1);
  if (!worker) throw new Error('Expected the fake worker to be constructed');
  return { client, worker, onFatal };
}

async function expectFatalClosure(
  client: CryptoClient,
  worker: FakeWorker,
  onFatal: FatalSpy,
  pending: Observation[],
  deliverLateEvents: () => void,
) {
  await flushMicrotasks();
  for (const observation of pending) expectRejected(observation);
  expect(onFatal).toHaveBeenCalledTimes(1);
  expect(worker.terminate).toHaveBeenCalledTimes(1);
  expect(worker.onmessage).toBeNull();
  expect(worker.onerror).toBeNull();
  expect(worker.onmessageerror).toBeNull();
  expect(vi.getTimerCount()).toBe(0);

  const posts = worker.postMessage.mock.calls.length;
  deliverLateEvents();
  client.close();
  const future = observe(client.call(request('after-fatal')));
  await flushMicrotasks();
  expectRejected(future);
  await vi.advanceTimersByTimeAsync(OPERATION_TIMEOUT_MS + STARTUP_TIMEOUT_MS);
  for (const observation of pending) expectRejected(observation);
  expect(onFatal).toHaveBeenCalledTimes(1);
  expect(worker.terminate).toHaveBeenCalledTimes(1);
  expect(worker.postMessage).toHaveBeenCalledTimes(posts);
  expect(vi.getTimerCount()).toBe(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWorker.instances = [];
  FakeWorker.constructorFails = false;
  FakeWorker.initialSendHook = undefined;
  vi.stubGlobal('Worker', FakeWorker);
});

afterEach(() => {
  try {
    for (const client of clients.splice(0)) client.close();
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    FakeWorker.instances = [];
    FakeWorker.initialSendHook = undefined;
  }
});

describe('CryptoClient worker lifecycle', () => {
  it('probes a module worker, queues until ready, and maps out-of-order replies by ID', async () => {
    const { client, worker, onFatal } = createClient();
    expect(typeof worker.url).toBe('string');
    expect(worker.url).toBe(expectedWorkerUrl);
    expect(worker.options).toEqual({ type: 'module' });
    expect(worker.postMessage.mock.calls[0][0]).toEqual({ type: 'ping' });

    const requests = [request('one'), request('two'), request('three')];
    const first = observe(client.call(requests[0]));
    const second = observe(client.call(requests[1]));
    const third = observe(client.call(requests[2]));
    expect(worker.requests()).toEqual([]);
    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
    expect(worker.probes()).toHaveLength(2);
    expect(worker.requests()).toEqual([]);
    for (const observation of [first, second, third]) expectPending(observation);

    worker.message({ ready: true });
    await flushMicrotasks();
    const sent = worker.requests();
    expect(sent).toHaveLength(3);
    expect(sent.map(({ request: sentRequest }) => sentRequest)).toEqual(requests);
    expect(new Set(sent.map(({ id }) => id)).size).toBe(3);
    for (const { id } of sent) expect(Number.isSafeInteger(id)).toBe(true);

    worker.message({ id: sent[2].id, result: undefined });
    await flushMicrotasks();
    expectResolved(third, undefined);
    expectPending(first);
    expectPending(second);

    // A retry may already have reached the worker before the first acknowledgement arrived.
    worker.message({ ready: true });
    worker.message({ id: sent[0].id, result: 'first result' });
    worker.message({ id: sent[1].id, result: { value: 'second result' } });
    await flushMicrotasks();
    expectResolved(first, 'first result');
    expectResolved(second, { value: 'second result' });
    expectResolved(third, undefined);
    expect(onFatal).not.toHaveBeenCalled();
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    const posts = worker.postMessage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(OPERATION_TIMEOUT_MS * 2);
    expect(worker.postMessage).toHaveBeenCalledTimes(posts);
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('snapshots nested request data while waiting for the worker to become ready', async () => {
    const { client, worker } = createClient();
    const entry = {
      name: 'Example',
      username: 'alice',
      password: 'before',
      url: '',
      notes: '',
      folder: '',
      favorite: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const call = observe(
      client.call({ op: 'encrypt', vaultId: 'vault', id: 'item', version: 1, entry }),
    );
    entry.password = 'after';
    worker.message({ ready: true });
    const [sent] = worker.requests();
    expect(sent.request).toMatchObject({ entry: { password: 'before' } });
    worker.message({ id: sent.id, result: 'done' });
    await flushMicrotasks();
    expectResolved(call, 'done');
  });

  it('reports missing structured cloning rather than retaining a mutable startup request', async () => {
    const { client, worker, onFatal } = createClient();
    vi.stubGlobal('structuredClone', undefined);
    const call = observe(client.call(request('one')));
    await flushMicrotasks();
    expectRejected(
      call,
      'This browser cannot safely queue cryptographic requests. Update your browser.',
    );
    expect(worker.requests()).toEqual([]);
    expect(onFatal).not.toHaveBeenCalled();
    client.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('installs handlers before probing so an immediate acknowledgement cannot be lost', async () => {
    FakeWorker.initialSendHook = (message) => {
      if (isProbe(message)) FakeWorker.instances.at(-1)?.message({ ready: true });
    };
    const { client, worker, onFatal } = createClient();
    expect(worker.probes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    const call = observe(client.call(request('immediate-ready')));
    const sent = worker.requests();
    expect(sent).toHaveLength(1);
    worker.message({ id: sent[0].id, result: 'ready' });
    await flushMicrotasks();
    expectResolved(call, 'ready');
    expect(onFatal).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects an ordinary request error without closing the worker or losing other calls', async () => {
    const { client, worker, onFatal } = createClient();
    worker.message({ ready: true });
    const failed = observe(client.call(request('bad-credentials')));
    const ongoing = observe(client.call(request('ongoing')));
    const [failedPost, ongoingPost] = worker.requests();

    worker.message({ id: failedPost.id, error: 'Invalid credential' });
    await flushMicrotasks();
    expectRejected(failed, 'Invalid credential');
    expectPending(ongoing);
    expect(onFatal).not.toHaveBeenCalled();
    expect(worker.terminate).not.toHaveBeenCalled();

    const subsequent = observe(client.call(request('subsequent')));
    const subsequentPost = worker.requests()[2];
    worker.message({ id: subsequentPost.id, result: 'new call worked' });
    worker.message({ id: ongoingPost.id, result: 'ongoing call worked' });
    await flushMicrotasks();
    expectResolved(ongoing, 'ongoing call worked');
    expectResolved(subsequent, 'new call worked');
    expectRejected(failed, 'Invalid credential');
    expect(onFatal).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['constructor throws', 'Worker is missing', 'initial probe throws'])(
    'surfaces %s synchronously without leaving a worker or timer behind',
    (failure) => {
      const onFatal = fatalSpy();
      if (failure === 'constructor throws') FakeWorker.constructorFails = true;
      if (failure === 'Worker is missing') vi.stubGlobal('Worker', undefined);
      if (failure === 'initial probe throws') {
        FakeWorker.initialSendHook = () => {
          throw new Error('postMessage failed');
        };
      }

      // No client was returned and no calls can be pending. Report the error to the
      // constructor caller, not through a callback that could observe an unassigned client.
      expect(() => new CryptoClient(onFatal)).toThrow(/cryptographic worker/i);
      expect(onFatal).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      if (failure === 'initial probe throws') {
        expect(FakeWorker.instances).toHaveLength(1);
        expect(FakeWorker.instances[0].terminate).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('fails a silent startup at its deadline, settling every queued call', async () => {
    const { client, worker, onFatal } = createClient();
    const first = observe(client.call(request('one')));
    const second = observe(client.call(request('two')));
    const late = captureLateEvents(worker);

    await vi.advanceTimersByTimeAsync(STARTUP_TIMEOUT_MS - 1);
    expect(worker.probes().length).toBeGreaterThan(1);
    expect(worker.requests()).toEqual([]);
    expectPending(first);
    expectPending(second);
    expect(onFatal).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expectFatalClosure(client, worker, onFatal, [first, second], late);
  });

  it('also times out a silent startup when no calls have been made', async () => {
    const { client, worker, onFatal } = createClient();
    const late = captureLateEvents(worker);
    await vi.advanceTimersByTimeAsync(STARTUP_TIMEOUT_MS);
    await expectFatalClosure(client, worker, onFatal, [], late);
  });

  it('treats a failed retry probe as fatal and rejects the locally queued calls', async () => {
    const { client, worker, onFatal } = createClient();
    const first = observe(client.call(request('one')));
    const second = observe(client.call(request('two')));
    const late = captureLateEvents(worker);
    worker.sendHook = (message) => {
      if (isProbe(message)) throw new Error('probe transport failed');
    };

    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
    expect(worker.requests()).toEqual([]);
    await expectFatalClosure(client, worker, onFatal, [first, second], late);
  });

  it.each([
    ['before ready', 'error'],
    ['before ready', 'messageerror'],
    ['after ready', 'error'],
    ['after ready', 'messageerror'],
  ])('fails closed on %s %s and ignores subsequent events', async (phase, event) => {
    const { client, worker, onFatal } = createClient();
    if (phase === 'after ready') worker.message({ ready: true });
    const first = observe(client.call(request('one')));
    const second = observe(client.call(request('two')));
    const late = captureLateEvents(worker);

    if (event === 'error') worker.error();
    else worker.messageError();
    await expectFatalClosure(client, worker, onFatal, [first, second], late);
  });

  it('still settles every pending call if terminating the worker throws', async () => {
    const { client, worker, onFatal } = createClient();
    worker.message({ ready: true });
    const first = observe(client.call(request('one')));
    const second = observe(client.call(request('two')));
    const late = captureLateEvents(worker);
    worker.terminate.mockImplementation(() => {
      throw new Error('host could not terminate worker');
    });

    worker.error();
    await expectFatalClosure(client, worker, onFatal, [first, second], late);
  });

  it('treats a fatal worker message during startup as fatal', async () => {
    const { client, worker, onFatal } = createClient();
    const first = observe(client.call(request('one')));
    const second = observe(client.call(request('two')));
    const late = captureLateEvents(worker);

    worker.message({ fatal: true });
    await expectFatalClosure(client, worker, onFatal, [first, second], late);
  });

  it('rejects an operation reply received before the ready acknowledgement', async () => {
    const { client, worker, onFatal } = createClient();
    const first = observe(client.call(request('one')));
    const second = observe(client.call(request('two')));
    const late = captureLateEvents(worker);
    expect(worker.requests()).toEqual([]);

    worker.message({ id: 1, result: 'unsolicited' });
    await expectFatalClosure(client, worker, onFatal, [first, second], late);
  });

  const malformedReplies: Array<[string, (id: number) => unknown]> = [
    ['fatal reply', () => ({ fatal: true })],
    ['invalid fatal marker', () => ({ fatal: false })],
    ['null', () => null],
    ['primitive', () => 'not a reply'],
    ['array', () => []],
    ['missing ID', () => ({ result: 'value' })],
    ['string ID', () => ({ id: '1', result: 'value' })],
    ['fractional ID', () => ({ id: 1.5, result: 'value' })],
    ['unsafe ID', () => ({ id: Number.MAX_SAFE_INTEGER + 1, result: 'value' })],
    ['unknown ID', (id) => ({ id: id + 1_000, result: 'value' })],
    ['missing result and error', (id) => ({ id })],
    ['both result and error', (id) => ({ id, result: 'value', error: 'failure' })],
    ['empty error', (id) => ({ id, error: '' })],
    ['non-string error', (id) => ({ id, error: { message: 'failure' } })],
    ['invalid ready marker', () => ({ ready: false })],
    ['ready mixed with a reply', (id) => ({ ready: true, id, result: 'value' })],
  ];

  it.each(malformedReplies)('fails closed on %s', async (_description, makeReply) => {
    const { client, worker, onFatal } = createClient();
    worker.message({ ready: true });
    const first = observe(client.call(request('one')));
    const second = observe(client.call(request('two')));
    const late = captureLateEvents(worker);
    const [firstPost] = worker.requests();

    worker.message(makeReply(firstPost.id));
    await expectFatalClosure(client, worker, onFatal, [first, second], late);
  });

  it('treats a duplicate reply as fatal without resettling the completed call', async () => {
    const { client, worker, onFatal } = createClient();
    worker.message({ ready: true });
    const first = observe(client.call(request('one')));
    const second = observe(client.call(request('two')));
    const [firstPost] = worker.requests();
    const late = captureLateEvents(worker);

    worker.message({ id: firstPost.id, result: 'done' });
    await flushMicrotasks();
    expectResolved(first, 'done');
    expectPending(second);
    worker.message({ id: firstPost.id, result: 'duplicate' });
    await expectFatalClosure(client, worker, onFatal, [second], late);
    expectResolved(first, 'done');
  });

  it('fails closed if a ready worker silently hangs with several pending requests', async () => {
    const { client, worker, onFatal } = createClient();
    worker.message({ ready: true });
    const first = observe(client.call(request('one')));
    const second = observe(client.call(request('two')));
    const late = captureLateEvents(worker);

    await vi.advanceTimersByTimeAsync(OPERATION_TIMEOUT_MS - 1);
    expectPending(first);
    expectPending(second);
    expect(onFatal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expectFatalClosure(client, worker, onFatal, [first, second], late);
  });

  it.each(['success', 'request error'])(
    'resets the oldest-job timer after a queued %s, then times out the next stalled job',
    async (progress) => {
      const { client, worker, onFatal } = createClient();
      const first = observe(client.call(request('one')));
      const second = observe(client.call(request('two')));
      const third = observe(client.call(request('three')));
      worker.message({ ready: true });
      const sent = worker.requests();
      expect(sent).toHaveLength(3);
      const late = captureLateEvents(worker);

      await vi.advanceTimersByTimeAsync(OPERATION_TIMEOUT_MS - 1);
      if (progress === 'success') worker.message({ id: sent[0].id, result: 'first done' });
      else worker.message({ id: sent[0].id, error: 'first failed normally' });
      await flushMicrotasks();
      if (progress === 'success') expectResolved(first, 'first done');
      else expectRejected(first, 'first failed normally');
      expectPending(second);
      expectPending(third);
      expect(onFatal).not.toHaveBeenCalled();

      // Cross the original deadline: completion of the oldest job gave the next one
      // its own budget, rather than charging all queued jobs from their submission time.
      await vi.advanceTimersByTimeAsync(1);
      expectPending(second);
      expectPending(third);
      expect(onFatal).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(OPERATION_TIMEOUT_MS - 2);
      worker.message({ id: sent[1].id, result: 'second done' });
      await flushMicrotasks();
      expectResolved(second, 'second done');

      await vi.advanceTimersByTimeAsync(OPERATION_TIMEOUT_MS - 1);
      expectPending(third);
      expect(onFatal).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expectFatalClosure(client, worker, onFatal, [third], late);
      if (progress === 'success') expectResolved(first, 'first done');
      else expectRejected(first, 'first failed normally');
      expectResolved(second, 'second done');
    },
  );

  it('does not extend a stalled oldest job when another reply or new request arrives', async () => {
    const { client, worker, onFatal } = createClient();
    worker.message({ ready: true });
    const oldest = observe(client.call(request('oldest')));
    const later = observe(client.call(request('later')));
    const [, laterPost] = worker.requests();
    const late = captureLateEvents(worker);

    await vi.advanceTimersByTimeAsync(OPERATION_TIMEOUT_MS - 1);
    worker.message({ id: laterPost.id, result: 'out of order' });
    await flushMicrotasks();
    expectResolved(later, 'out of order');
    expectPending(oldest);
    const newest = observe(client.call(request('newest')));
    await vi.advanceTimersByTimeAsync(1);
    await expectFatalClosure(client, worker, onFatal, [oldest, newest], late);
    expectResolved(later, 'out of order');
  });

  it.each(['before ready', 'after ready'])(
    'makes repeated close harmless and cancels timers %s',
    async (phase) => {
      const { client, worker, onFatal } = createClient();
      if (phase === 'after ready') worker.message({ ready: true });
      const first = observe(client.call(request('one')));
      const second = observe(client.call(request('two')));
      const late = captureLateEvents(worker);

      client.close();
      client.close();
      await flushMicrotasks();
      expectRejected(first);
      expectRejected(second);
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      expect(onFatal).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(worker.onmessage).toBeNull();
      expect(worker.onerror).toBeNull();
      expect(worker.onmessageerror).toBeNull();

      const posts = worker.postMessage.mock.calls.length;
      late();
      const future = observe(client.call(request('after-close')));
      await flushMicrotasks();
      expectRejected(future);
      await vi.advanceTimersByTimeAsync(OPERATION_TIMEOUT_MS + STARTUP_TIMEOUT_MS);
      expectRejected(first);
      expectRejected(second);
      expect(worker.postMessage).toHaveBeenCalledTimes(posts);
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      expect(onFatal).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('settles a synchronous postMessage failure during the ready queue flush and continues', async () => {
    const { client, worker, onFatal } = createClient();
    const badRequest = request('bad-send');
    const goodRequest = request('good-send');
    const failed = observe(client.call(badRequest));
    const good = observe(client.call(goodRequest));
    worker.sendHook = (message) => {
      if (
        isPostedRequest(message) &&
        message.request.op === 'initialize' &&
        message.request.vaultId === 'vault-bad-send'
      ) {
        throw new Error('structured clone failed');
      }
    };

    // Both rejection observers are installed before ready causes the queued sends.
    worker.message({ ready: true });
    await flushMicrotasks();
    expectRejected(failed);
    expectPending(good);
    expect(worker.requests()).toHaveLength(2);
    worker.message({ id: worker.requests()[1].id, result: 'delivered' });
    await flushMicrotasks();
    expectResolved(good, 'delivered');
    expect(onFatal).not.toHaveBeenCalled();
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects only a synchronous postMessage failure after ready and keeps other calls usable', async () => {
    const { client, worker, onFatal } = createClient();
    worker.message({ ready: true });
    const ongoing = observe(client.call(request('ongoing')));
    const ongoingPost = worker.requests()[0];
    const badRequest = request('bad-send');
    worker.sendHook = (message) => {
      if (isPostedRequest(message) && message.request === badRequest) {
        throw new Error('structured clone failed');
      }
    };

    // This throw happens inside call(), so observe its returned promise in the same turn.
    const failed = observe(client.call(badRequest));
    const subsequent = observe(client.call(request('subsequent')));
    const subsequentPost = worker.requests()[2];
    await flushMicrotasks();
    expectRejected(failed);
    expectPending(ongoing);
    expectPending(subsequent);
    expect(onFatal).not.toHaveBeenCalled();

    worker.message({ id: subsequentPost.id, result: 'subsequent worked' });
    worker.message({ id: ongoingPost.id, result: 'ongoing worked' });
    await flushMicrotasks();
    expectResolved(ongoing, 'ongoing worked');
    expectResolved(subsequent, 'subsequent worked');
    expectRejected(failed);
    expect(onFatal).not.toHaveBeenCalled();
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('crypto worker transport', () => {
  it('closes even when posting a fatal notification itself throws', async () => {
    const scope = {
      onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
      onmessageerror: null as ((event: MessageEvent<unknown>) => void) | null,
      postMessage: vi.fn((message: unknown) => {
        if (typeof message === 'object' && message !== null && 'fatal' in message) {
          throw new Error('fatal notification could not be delivered');
        }
      }),
      close: vi.fn(),
    };
    vi.stubGlobal('self', scope);
    vi.resetModules();
    try {
      // A static import would install handlers before the isolated self stub exists.
      await import('../src/crypto.worker');
      const onmessage = scope.onmessage;
      const onmessageerror = scope.onmessageerror;
      expect(onmessage).toBeTypeOf('function');
      expect(onmessageerror).toBeTypeOf('function');
      if (!onmessage || !onmessageerror) throw new Error('Worker handlers were not installed');

      onmessage({ data: { type: 'ping' } } as MessageEvent<unknown>);
      await flushMicrotasks();
      expect(scope.postMessage).toHaveBeenCalledWith({ ready: true });
      const event = { data: undefined } as MessageEvent<unknown>;
      expect(() => onmessageerror(event)).not.toThrow();
      expect(scope.postMessage).toHaveBeenCalledWith({ fatal: true });
      expect(scope.close).toHaveBeenCalledTimes(1);
      expect(() => onmessageerror(event)).not.toThrow();
      expect(scope.close).toHaveBeenCalledTimes(1);
      expect(
        scope.postMessage.mock.calls.filter(([message]) => {
          return typeof message === 'object' && message !== null && 'fatal' in message;
        }),
      ).toHaveLength(1);
    } finally {
      vi.resetModules();
    }
  });

  it('fails closed if posting an operation error response throws', async () => {
    const scope = {
      onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
      onmessageerror: null as ((event: MessageEvent<unknown>) => void) | null,
      postMessage: vi.fn((message: unknown) => {
        if (
          typeof message === 'object' &&
          message !== null &&
          'id' in message &&
          'error' in message
        ) {
          throw new Error('operation response could not be delivered');
        }
      }),
      close: vi.fn(),
    };
    vi.stubGlobal('self', scope);
    vi.resetModules();
    try {
      // Reload only after installing self, so this test owns the worker's module state.
      await import('../src/crypto.worker');
      const onmessage = scope.onmessage;
      if (!onmessage) throw new Error('Worker handler was not installed');
      const lockedRequest: CryptoRequest = {
        op: 'encrypt',
        vaultId: '11111111-1111-4111-8111-111111111111',
        id: '22222222-2222-4222-8222-222222222222',
        version: 1,
        entry: {
          name: 'Example',
          username: 'alice',
          password: 'secret',
          url: '',
          notes: '',
          folder: '',
          favorite: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      };

      // The worker owns its serialized promise chain; its catch must observe a failed send.
      onmessage({ data: { id: 7, request: lockedRequest } } as MessageEvent<unknown>);
      await flushMicrotasks();
      expect(scope.postMessage).toHaveBeenCalledWith({ id: 7, error: 'Vault locked' });
      expect(scope.postMessage).toHaveBeenCalledWith({ fatal: true });
      expect(scope.close).toHaveBeenCalledTimes(1);

      const posts = scope.postMessage.mock.calls.length;
      onmessage({ data: { id: 8, request: lockedRequest } } as MessageEvent<unknown>);
      await flushMicrotasks();
      expect(scope.postMessage).toHaveBeenCalledTimes(posts);
      expect(scope.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.resetModules();
    }
  });
});
