import { useEffect, useRef, useState, type FormEvent } from 'react';
import { flushSync } from 'react-dom';
import { itemDecision, type ItemWrite } from '../shared/item-reconciliation';
import { IDLE_MS, sameValue, sameWrapping } from '../shared/vault-binding';
import {
  MAX_ITEMS,
  entrySchema,
  type Bundle,
  type Entry,
  type Envelope,
  type Metadata,
  type Session,
  type Snapshot,
} from '../shared/protocol';
import {
  ApiError,
  VaultChangedError,
  bootstrap,
  metadata,
  request,
  snapshot,
  writeOutcomeUnknown,
} from './api';
import { CryptoClient } from './crypto-client';
import { generatePassword, type GeneratorOptions } from './generator';

type Row = { id: string; version: number; entry: Entry };
type RefreshResult = { snapshot: Snapshot; rows: Row[] };
type Scope = (() => void) & { signal: AbortSignal };
type Sensitive = {
  credential?: string;
  password?: string;
  entry?: Entry;
  entries?: Entry[];
};
type Binding = { session: Session; vaultId: string };
type InitializationAttempt = {
  id: string;
  bundle: Bundle;
  secret: { value: string };
  submitted?: boolean;
  committed?: boolean;
  uncertain?: boolean;
  retryable?: boolean;
};
// Only encrypted initialization material survives a lock, keyed by principal.
type InitializationReceipt = {
  id: string;
  bundle: Bundle;
  outcome: 'pending' | 'pending-unknown' | 'unknown' | 'rejected' | 'committed';
};
type ItemAttempt = ItemWrite & {
  uncertain?: boolean;
  superseded?: boolean;
  retryable?: boolean;
};
// Kept only in memory across a lock: never retain the plaintext draft.
type ItemReceipt = {
  key: string;
  attempt: ItemAttempt;
  pending: boolean;
};
type ImportAttempt = {
  id: string;
  data: Envelope;
  confirmed: number;
  expectedWrappingVersion: number;
  superseded?: boolean;
  retryable?: boolean;
};
type ImportReceipt = {
  key: string;
  attempt: ImportAttempt;
  pending: boolean;
  committed: boolean;
};
type ImportNotice = { message: string; retry: string; attemptId?: string };
type WrappingAttempt = {
  vaultId: string;
  expectedVersion: number;
  bundle: Bundle;
  kind: 'master password' | 'recovery key';
  base: Metadata;
  outcome?: 'unknown' | 'rejected' | 'committed';
  retryable?: boolean;
};
type WrappingReceipt = {
  key: string;
  attempt: WrappingAttempt;
  pending: boolean;
  generation: number;
};
type InFlightMutation = {
  kind: 'entry' | 'import' | 'credential' | 'initialization';
  committed: boolean;
  item?: ItemReceipt;
  import?: ImportReceipt;
  wrapping?: WrappingReceipt;
};
const itemReceiptKey = ({ session, vaultId }: Binding) =>
  JSON.stringify([session.identity, vaultId]);
type Timestamp = { wall: number; monotonic: number };
const timestamp = (): Timestamp => ({ wall: Date.now(), monotonic: performance.now() });
const elapsed = (start: Timestamp) =>
  Math.max(0, Date.now() - start.wall, performance.now() - start.monotonic);
const rateLimitText = (error: unknown) =>
  error instanceof ApiError && error.status === 429 ? ` ${error.message}` : '';
const emptyEntry = (): Entry => ({
  name: '',
  username: '',
  password: '',
  url: '',
  notes: '',
  folder: '',
  favorite: false,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});
const errorText = (error: unknown) => (error instanceof Error ? error.message : 'Operation failed');

function Shield() {
  return (
    <svg viewBox="0 0 32 36" aria-hidden="true">
      <path d="M16 2 29 7v10c0 8-5 13-13 17C8 30 3 25 3 17V7z" fill="currentColor" />
      <path d="m10 17 4 4 8-9" fill="none" stroke="var(--bg)" strokeWidth="3" />
    </svg>
  );
}
function Field({
  title,
  name,
  type = 'text',
  required = false,
  minLength,
}: {
  title: string;
  name: string;
  type?: string;
  required?: boolean;
  minLength?: number;
}) {
  return (
    <label>
      {title}
      <input
        name={name}
        type={type}
        required={required}
        minLength={minLength}
        maxLength={1024}
        autoComplete="off"
        spellCheck={false}
      />
    </label>
  );
}

export function App() {
  const [meta, setMeta] = useState<Metadata | null | undefined>();
  const [encrypted, setEncrypted] = useState<Snapshot | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [unlocked, setUnlocked] = useState(false);
  const [sessionChecking, setSessionChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [messageState, setMessageState] = useState<{ text: string; key: string | null }>({
    text: '',
    key: null,
  });
  const [pending, setPending] = useState<InitializationAttempt | null>(null);
  const [draft, setDraft] = useState<Row | null>(null);
  const [dirty, setDirty] = useState(false);
  const [itemAttempt, setItemAttempt] = useState<ItemAttempt | null>(null);
  const [importAttempt, setImportAttempt] = useState<ImportAttempt | null>(null);
  const [importNotice, setImportNoticeState] = useState<ImportNotice | null>(null);
  const [wrappingAttempt, setWrappingAttempt] = useState<WrappingAttempt | null>(null);
  const [initializationRetry, setInitializationRetry] = useState<string | null>(null);
  const [initializationNotice, setInitializationNotice] = useState<{
    identity: string;
    text: string;
  } | null>(null);
  const [, setReceiptRevision] = useState(0);
  const [wrappingNeedsSync, setWrappingNeedsSync] = useState(false);
  const [credentialNotice, setCredentialNoticeState] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [view, setView] = useState('vault');
  const [showPassword, setShowPassword] = useState(false);
  const [generated, setGenerated] = useState('');
  const [generator, setGenerator] = useState<GeneratorOptions>({
    length: 24,
    uppercase: true,
    lowercase: true,
    numbers: true,
    symbols: true,
  });
  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem('vaultflare-theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });
  const client = useRef<CryptoClient | null>(null);
  const binding = useRef<Binding | null>(null);
  const acceptedWrapping = useRef<Metadata | null>(null);
  const gate = useRef<{ session: Session; vaultId: string | null } | null>(null);
  const validation = useRef(0);
  const generation = useRef(0);
  const inFlight = useRef<InFlightMutation | null>(null);
  const lockedItems = useRef(new Map<string, ItemReceipt>());
  const lockedImports = useRef(new Map<string, ImportReceipt>());
  const initializationReceipts = useRef(new Map<string, InitializationReceipt>());
  const wrappingReceipts = useRef(new Map<string, WrappingReceipt>());
  const importNotices = useRef(new Map<string, ImportNotice>());
  const credentialNotices = useRef(new Map<string, string>());
  const sensitive = useRef<Sensitive | null>(null);
  const pendingSecret = useRef<{ value: string } | null>(null);
  const readAbort = useRef<AbortController | null>(null);
  const running = useRef(false);
  const idleArmed = useRef(false);
  const lastActive = useRef(timestamp());
  const clipboard = useRef<{ value: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const latestSync = useRef<() => void>(() => {});
  const message =
    messageState.key &&
    (sessionChecking || !binding.current || itemReceiptKey(binding.current) !== messageState.key)
      ? ''
      : messageState.text;

  function setMessage(value: string, scope: Binding | null = binding.current) {
    setMessageState({ text: value, key: scope ? itemReceiptKey(scope) : null });
  }

  function setImportNotice(
    value: string,
    scope: Binding | null = binding.current,
    error?: unknown,
    attemptId?: string,
  ) {
    if (!scope) return;
    const key = itemReceiptKey(scope);
    const active = inFlight.current?.import;
    const notice = value
      ? {
          message: value,
          retry: rateLimitText(error),
          attemptId: attemptId ?? (active?.key === key ? active.attempt.id : undefined),
        }
      : null;
    if (notice) importNotices.current.set(key, notice);
    else importNotices.current.delete(key);
    if (binding.current && itemReceiptKey(binding.current) === key) setImportNoticeState(notice);
  }
  function acknowledgeImport(receipt: ImportReceipt, mutation: InFlightMutation, scope: Binding) {
    receipt.pending = false;
    receipt.committed = true;
    mutation.committed = true;
    if (inFlight.current !== mutation && lockedImports.current.get(receipt.key) === receipt)
      setImportNotice(
        `Import stopped after ${receipt.attempt.confirmed + 1} confirmed entries. The last entry committed before locking; check its status before importing again.`,
        scope,
        undefined,
        receipt.attempt.id,
      );
  }
  function updateImportThrottle(error: unknown) {
    if (!(error instanceof ApiError) || error.status !== 429 || !binding.current) return;
    const key = itemReceiptKey(binding.current);
    const previous = importNotices.current.get(key);
    if (!previous) return;
    const notice = { ...previous, retry: rateLimitText(error) };
    importNotices.current.set(key, notice);
    setImportNoticeState(notice);
  }
  function recordRateLimit(error: unknown) {
    updateImportThrottle(error);
    return rateLimitText(error);
  }
  function setCredentialNotice(value: string, scope: Binding | null = binding.current) {
    if (!scope) return;
    const key = itemReceiptKey(scope);
    if (value) credentialNotices.current.set(key, value);
    else credentialNotices.current.delete(key);
    if (binding.current && itemReceiptKey(binding.current) === key) setCredentialNoticeState(value);
  }
  function showInitializationReceipt(identity: string, receipt: InitializationReceipt) {
    const displayed = gate.current;
    if (
      !displayed ||
      displayed.session.identity !== identity ||
      initializationReceipts.current.get(identity) !== receipt
    )
      return;
    if (
      !client.current &&
      displayed.vaultId === null &&
      receipt.outcome !== 'pending' &&
      receipt.outcome !== 'pending-unknown'
    )
      setInitializationNotice({
        identity,
        text: 'The creation request has settled. Keep your previously saved recovery key and check the current vault metadata.',
      });
    setReceiptRevision((revision) => revision + 1);
  }
  function showWrappingReceipt(receipt: WrappingReceipt) {
    if (
      wrappingReceipts.current.get(receipt.key) === receipt &&
      binding.current &&
      itemReceiptKey(binding.current) === receipt.key
    ) {
      const mutation = inFlight.current;
      if (mutation && mutation.wrapping === receipt && receipt.attempt.outcome === 'committed')
        mutation.committed = true;
      setWrappingAttempt({ ...receipt.attempt, retryable: false });
    }
  }

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('vaultflare-theme', theme);
    } catch {
      /* Preference persistence is optional. */
    }
  }, [theme]);

  async function clearClipboard() {
    const owned = clipboard.current;
    clipboard.current = null;
    if (!owned) return;
    clearTimeout(owned.timer);
    try {
      if ((await navigator.clipboard.readText()) === owned.value)
        await navigator.clipboard.writeText('');
    } catch {
      /* Browser may deny background access. */
    }
  }
  function clearSensitive(value = sensitive.current) {
    if (!value) return;
    value.credential = undefined;
    value.password = undefined;
    value.entry = undefined;
    if (value.entries) value.entries.length = 0;
    value.entries = undefined;
    if (sensitive.current === value) sensitive.current = null;
  }
  function lock(reason = 'Vault locked. Your encryption keys have been released.') {
    const mutation = inFlight.current;
    const scope = binding.current;
    if (mutation?.kind === 'entry' && mutation.item)
      lockedItems.current.set(mutation.item.key, mutation.item);
    if (mutation?.kind === 'import' && mutation.import)
      lockedImports.current.set(mutation.import.key, mutation.import);
    clearSensitive();
    if (pendingSecret.current) pendingSecret.current.value = '';
    pendingSecret.current = null;
    readAbort.current?.abort();
    readAbort.current = null;
    inFlight.current = null;
    validation.current++;
    setSessionChecking(false);
    generation.current++;
    idleArmed.current = false;
    client.current?.close();
    client.current = null;
    binding.current = null;
    acceptedWrapping.current = null;
    running.current = false;
    setBusy(false);
    setUnlocked(false);
    setPending(null);
    setInitializationRetry(null);
    setRows([]);
    setEncrypted(null);
    setDraft(null);
    setDirty(false);
    setItemAttempt(null);
    setImportAttempt(null);
    setImportNoticeState(null);
    setCredentialNoticeState('');
    setWrappingAttempt(null);
    setWrappingNeedsSync(false);
    setQuery('');
    setFilter('all');
    setView('vault');
    setShowPassword(false);
    setGenerated('');
    void clearClipboard();
    if (mutation?.kind === 'credential') {
      setCredentialNotice(
        mutation.committed
          ? 'A credential change committed before locking. Keep the new credential and verify the current credentials; later changes may have occurred.'
          : 'A credential change may have committed before locking. Keep both old and new credentials until you verify which works.',
        scope,
      );
    }
    setMessage(reason, null);
  }
  async function loadGate(epoch: number) {
    try {
      const session = await bootstrap();
      const result = await metadata(session);
      if (generation.current === epoch) {
        gate.current = { session, vaultId: result?.id ?? null };
        setMeta(result);
      }
    } catch (error) {
      if (generation.current === epoch) setMessage(errorText(error));
    }
  }
  async function run(task: (check: Scope) => Promise<void>) {
    if (running.current || !idleArmed.current) return;
    running.current = true;
    setBusy(true);
    setMessage('');
    const epoch = generation.current;
    const validationEpoch = validation.current;
    const controller = new AbortController();
    const held = sensitive.current;
    readAbort.current = controller;
    const check: Scope = Object.assign(
      () => {
        if (generation.current !== epoch) throw new Error('Vault locked');
        if (validation.current !== validationEpoch) {
          lock('Vault locked because session validation changed.');
          throw new Error('Vault locked');
        }
        if (idleArmed.current && elapsed(lastActive.current) >= IDLE_MS) {
          lock('Locked after five minutes of inactivity.');
          throw new Error('Vault locked');
        }
      },
      { signal: controller.signal },
    );
    try {
      check();
      await task(check);
      check();
    } catch (error) {
      if (generation.current === epoch && elapsed(lastActive.current) >= IDLE_MS) {
        lock('Locked after five minutes of inactivity.');
      } else if (generation.current === epoch) {
        if (
          error instanceof VaultChangedError ||
          (error instanceof ApiError && [401, 403].includes(error.status))
        ) {
          lock(error.message);
          setMeta(undefined);
          void loadGate(generation.current);
        } else {
          updateImportThrottle(error);
          if (!unlocked && !pending) {
            client.current?.close();
            client.current = null;
            binding.current = null;
            idleArmed.current = false;
          }
          setMessage(errorText(error));
        }
      }
    } finally {
      clearSensitive(held);
      if (readAbort.current === controller) readAbort.current = null;
      if (generation.current === epoch) {
        running.current = false;
        setBusy(false);
      }
    }
  }
  function newClient(session: Session, vaultId: string) {
    client.current?.close();
    acceptedWrapping.current = null;
    binding.current = { session, vaultId };
    const next = new CryptoClient((error) => {
      if (client.current === next) lock(error.message);
    });
    client.current = next;
    return next;
  }
  function currentBinding() {
    if (!binding.current || !client.current) throw new VaultChangedError();
    return binding.current;
  }
  function requireAcceptedWrapping(fresh: Metadata, expected = acceptedWrapping.current) {
    if (expected && !sameWrapping(fresh, expected)) {
      lock('Vault credentials changed. Unlock the current vault to check the pending change.');
      setMeta(fresh);
      throw new Error('Vault locked');
    }
  }
  async function requireCurrentWrapping(current: Binding, check: Scope) {
    const fresh = await metadata(current.session, check.signal);
    check();
    if (!fresh || fresh.id !== current.vaultId) throw new VaultChangedError();
    if (!meta) throw new VaultChangedError();
    requireAcceptedWrapping(fresh, meta);
    return fresh;
  }
  async function refresh(
    check: Scope,
    committedWrapping?: WrappingAttempt,
    expectedWrapping?: Metadata,
  ) {
    const current = currentBinding();
    const next = await snapshot(current.session, current.vaultId, check, check.signal);
    check();
    if (
      committedWrapping &&
      !sameWrapping(next.metadata, {
        ...committedWrapping.base,
        wrappingVersion: committedWrapping.expectedVersion + 1,
        bundle: committedWrapping.bundle,
      })
    ) {
      lock('Vault locked because credentials were changed again.');
      setMeta(next.metadata);
      setCredentialNotice(
        `The ${committedWrapping.kind} change committed but was superseded by a later credential change. The new credential from this change may no longer work; verify the latest credentials before relying on them.`,
        current,
      );
      throw new Error('Vault locked');
    }
    if (expectedWrapping || !committedWrapping)
      requireAcceptedWrapping(next.metadata, expectedWrapping ?? acceptedWrapping.current);
    const nextRows = await client.current!.call<Row[]>({ op: 'decrypt', snapshot: next });
    check();
    acceptedWrapping.current = next.metadata;
    gate.current = { session: current.session, vaultId: next.metadata.id };
    setMeta(next.metadata);
    setEncrypted(next);
    setRows(nextRows);
    return { snapshot: next, rows: nextRows };
  }
  useEffect(() => {
    const epoch = generation.current;
    void loadGate(epoch);
    return () => {
      generation.current++;
    };
  }, []);
  useEffect(() => {
    const checkIdle = () => {
      if (idleArmed.current && elapsed(lastActive.current) >= IDLE_MS)
        lock('Locked after five minutes of inactivity.');
    };
    const active = (event: Event) => {
      if (!event.isTrusted) return;
      if (idleArmed.current && elapsed(lastActive.current) >= IDLE_MS) {
        lock('Locked after five minutes of inactivity.');
        return;
      }
      lastActive.current = timestamp();
    };
    const events = ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'touchmove', 'wheel'];
    for (const event of events) document.addEventListener(event, active, { passive: true });
    document.addEventListener('visibilitychange', checkIdle);
    window.addEventListener('focus', checkIdle);
    const timer = setInterval(checkIdle, 1000);
    return () => {
      for (const event of events) document.removeEventListener(event, active);
      document.removeEventListener('visibilitychange', checkIdle);
      window.removeEventListener('focus', checkIdle);
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    const conceal = () => {
      if (!idleArmed.current) return;
      if (running.current) {
        lock('Vault locked while the authenticated session was in the background.');
        return;
      }
      validation.current++;
      if (!binding.current) {
        lock('Vault locked while the authenticated session was in the background.');
        return;
      }
      flushSync(() => setSessionChecking(true));
    };
    const verify = () => {
      if (!idleArmed.current || document.visibilityState !== 'visible') return;
      const current = binding.current;
      if (!current) return;
      const epoch = generation.current;
      const token = ++validation.current;
      flushSync(() => setSessionChecking(true));
      void metadata(current.session)
        .then(async (fresh) => {
          if (generation.current !== epoch || token !== validation.current) return;
          if (elapsed(lastActive.current) >= IDLE_MS) {
            lock('Locked after five minutes of inactivity.');
          } else if (
            fresh?.id !== current.vaultId &&
            !(fresh === null && gate.current?.vaultId === null)
          ) {
            throw new VaultChangedError();
          } else {
            if (fresh) {
              requireAcceptedWrapping(fresh);
              const cryptoClient = client.current;
              if (!cryptoClient) throw new VaultChangedError();
              await cryptoClient.call({ op: 'decrypt', snapshot: { metadata: fresh, items: [] } });
              if (generation.current !== epoch || token !== validation.current) return;
              if (elapsed(lastActive.current) >= IDLE_MS) {
                lock('Locked after five minutes of inactivity.');
                return;
              }
            }
            setSessionChecking(false);
          }
        })
        .catch((error: unknown) => {
          if (generation.current !== epoch || token !== validation.current) return;
          lock(
            error instanceof VaultChangedError ||
              (error instanceof ApiError && [401, 403].includes(error.status))
              ? 'Your authenticated session or vault changed. Unlock again.'
              : 'Vault locked because the session could not be verified.',
          );
          setMeta(undefined);
          void loadGate(generation.current);
        });
    };
    const visibility = () => {
      if (document.visibilityState === 'hidden') conceal();
      else verify();
    };
    window.addEventListener('blur', conceal);
    window.addEventListener('focus', verify);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('blur', conceal);
      window.removeEventListener('focus', verify);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);
  useEffect(() => {
    const timer = setInterval(() => latestSync.current(), 60000);
    return () => {
      clearInterval(timer);
      client.current?.close();
    };
  }, []);
  latestSync.current = () => {
    if ((unlocked || pending) && !running.current && document.visibilityState === 'visible')
      void run(async (check) => {
        if (dirty || pending || itemAttempt || importAttempt || wrappingAttempt) {
          const current = currentBinding();
          const fresh = await metadata(current.session, check.signal);
          check();
          if (
            pending ? fresh && fresh.id !== current.vaultId : !fresh || fresh.id !== current.vaultId
          )
            throw new VaultChangedError();
          if (fresh) {
            requireAcceptedWrapping(fresh);
            await client.current!.call({ op: 'decrypt', snapshot: { metadata: fresh, items: [] } });
            check();
          }
        } else {
          await refresh(check);
        }
      });
  };

  async function copy(value: string) {
    const epoch = generation.current;
    const validationToken = validation.current;
    try {
      await clearClipboard();
      if (generation.current !== epoch || validation.current !== validationToken) return;
      if (elapsed(lastActive.current) >= IDLE_MS) {
        lock('Locked after five minutes of inactivity.');
        return;
      }
      await navigator.clipboard.writeText(value);
      clipboard.current = {
        value,
        timer: setTimeout(() => {
          void clearClipboard();
        }, 30000),
      };
      if (generation.current === epoch && elapsed(lastActive.current) >= IDLE_MS)
        lock('Locked after five minutes of inactivity.');
      if (generation.current !== epoch || validation.current !== validationToken) {
        await clearClipboard();
        return;
      }
      setMessage('Copied. Clipboard clearing will be attempted in 30 seconds.');
    } catch {
      if (generation.current === epoch) {
        if (elapsed(lastActive.current) >= IDLE_MS)
          lock('Locked after five minutes of inactivity.');
        else setMessage('Clipboard access was denied.');
      }
    }
  }
  function choose(row: Row | null) {
    if (running.current || itemAttempt) return;
    if (dirty && !window.confirm('Discard the unsaved draft?')) return;
    setDraft(row);
    setDirty(false);
    setShowPassword(false);
    setMessage('');
  }
  function update(field: keyof Entry, value: string | boolean) {
    if (!draft) return;
    setDraft({ ...draft, entry: { ...draft.entry, [field]: value } });
    setDirty(true);
  }
  function submitUnlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const held: Sensitive = { credential: String(data.get('credential')) };
    data.delete('credential');
    const recovery = data.get('recovery') === 'on';
    form.reset();
    if (running.current) return;
    sensitive.current = held;
    idleArmed.current = true;
    void run(async (check) => {
      const displayed = gate.current;
      if (!displayed?.vaultId) throw new VaultChangedError();
      const session = displayed.session;
      const fresh = await metadata(session, check.signal);
      check();
      if (!fresh || fresh.id !== displayed.vaultId) throw new VaultChangedError();
      const crypto = newClient(session, fresh.id);
      const unlocking = crypto.call({
        op: 'unlock',
        bundle: fresh.bundle,
        vaultId: fresh.id,
        credential: held.credential!,
        recovery,
      });
      held.credential = undefined;
      await unlocking;
      check();
      await refresh(check, undefined, fresh);
      check();
      const key = itemReceiptKey({ session, vaultId: fresh.id });
      const importNotice = importNotices.current.get(key);
      setImportNoticeState(importNotice ?? null);
      setCredentialNoticeState(credentialNotices.current.get(key) ?? '');
      const receipt = lockedItems.current.get(key);
      if (receipt) {
        setItemAttempt({ ...receipt.attempt, retryable: false });
        inFlight.current = {
          kind: 'entry',
          committed: receipt.attempt.committed,
          item: receipt,
        };
      }
      const importReceipt = lockedImports.current.get(key);
      if (importReceipt) {
        setImportAttempt({ ...importReceipt.attempt, retryable: false });
        inFlight.current = {
          kind: 'import',
          committed: importReceipt.committed,
          import: importReceipt,
        };
        if (importNotice?.attemptId !== importReceipt.attempt.id)
          setImportNotice(
            importReceipt.committed
              ? 'An import entry committed before lock. Check its status before importing again.'
              : 'An import entry may have committed before lock. Check its status before importing again.',
          );
      }
      const wrappingReceipt = wrappingReceipts.current.get(key);
      if (wrappingReceipt) {
        setWrappingAttempt({ ...wrappingReceipt.attempt, retryable: false });
        inFlight.current = {
          kind: 'credential',
          committed: wrappingReceipt.attempt.outcome === 'committed',
          wrapping: wrappingReceipt,
        };
        if (!credentialNotices.current.has(key))
          setCredentialNotice(
            wrappingReceipt.pending
              ? 'The previous credential request is still in progress. Keep both credentials and check its status after it settles.'
              : 'A previous credential change needs verification. Keep both credentials and check its status before another change.',
            { session, vaultId: fresh.id },
          );
      }
      setUnlocked(true);
    });
  }
  function submitInitialize(event: FormEvent<HTMLFormElement>) {
    if (gate.current && initializationReceipts.current.has(gate.current.session.identity)) {
      event.preventDefault();
      setMessage('Check the previous vault creation before preparing another candidate.', null);
      return;
    }
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const held: Sensitive = { password: String(data.get('password')) };
    if (held.password !== data.get('confirm')) {
      setMessage('Master passwords do not match.');
      return;
    }
    data.delete('password');
    data.delete('confirm');
    event.currentTarget.reset();
    if (running.current) return;
    sensitive.current = held;
    idleArmed.current = true;
    void run(async (check) => {
      const displayed = gate.current;
      if (!displayed || displayed.vaultId !== null) throw new VaultChangedError();
      const session = displayed.session;
      const fresh = await metadata(session, check.signal);
      check();
      if (initializationReceipts.current.has(session.identity)) return;
      if (fresh) throw new VaultChangedError();
      const id = crypto.randomUUID();
      const initializing = newClient(session, id).call<{ bundle: Bundle; recoverySecret: string }>({
        op: 'initialize',
        password: held.password!,
        vaultId: id,
      });
      held.password = undefined;
      const result = await initializing;
      check();
      const secret = { value: result.recoverySecret };
      pendingSecret.current = secret;
      setPending({ id, bundle: result.bundle, secret });
    });
  }
  async function finishInitialize(candidate: InitializationAttempt, check: Scope, retry = false) {
    const current = currentBinding();
    const identity = current.session.identity;
    let attempt = candidate;
    let receipt = initializationReceipts.current.get(identity);
    if (receipt && (receipt.id !== attempt.id || !sameValue(receipt.bundle, attempt.bundle)))
      return;
    if (
      retry &&
      (!attempt.retryable || attempt.committed || !receipt || receipt.outcome === 'committed')
    )
      return;
    if (receipt && (receipt.outcome === 'pending' || receipt.outcome === 'pending-unknown')) return;
    // A retry is enabled only after a settled request and an authenticated absent read.
    if (!attempt.submitted || retry) {
      const wasUnknown = receipt?.outcome === 'unknown' || !!attempt.uncertain;
      receipt = receipt ?? { id: attempt.id, bundle: attempt.bundle, outcome: 'pending' };
      receipt.outcome = wasUnknown ? 'pending-unknown' : 'pending';
      initializationReceipts.current.set(identity, receipt);
      attempt = { ...attempt, submitted: true, retryable: false };
      setPending(attempt);
      const mutation: InFlightMutation = { kind: 'initialization', committed: false };
      inFlight.current = mutation;
      try {
        await request(
          current.session,
          '/vault',
          { id: receipt.id, bundle: receipt.bundle },
          'POST',
        );
        receipt.outcome = 'committed';
        mutation.committed = true;
        showInitializationReceipt(identity, receipt);
        check();
        attempt = { ...attempt, committed: true };
        setPending(attempt);
      } catch (error) {
        if (receipt.outcome === 'pending' || receipt.outcome === 'pending-unknown') {
          receipt.outcome = wasUnknown || writeOutcomeUnknown(error) ? 'unknown' : 'rejected';
          showInitializationReceipt(identity, receipt);
        }
        check();
        if (
          error instanceof VaultChangedError ||
          (error instanceof ApiError && [401, 403].includes(error.status))
        )
          throw error;
        if (receipt.outcome === 'unknown') {
          attempt = { ...attempt, uncertain: true };
          setPending(attempt);
        }
        if (!(error instanceof ApiError && error.status === 409) && !writeOutcomeUnknown(error)) {
          if (attempt.uncertain) {
            setPending({ ...attempt, retryable: true });
            setMessage(
              `The retry was rejected, but the original vault creation may still commit. Keep your recovery key and check its status.${recordRateLimit(error)}`,
            );
            return;
          }
          initializationReceipts.current.delete(identity);
          inFlight.current = null;
          setPending({ ...attempt, submitted: false });
          throw error;
        }
      }
    }
    try {
      const fresh = await metadata(current.session, check.signal);
      check();
      if (!fresh) {
        if (!attempt.committed) {
          attempt = { ...attempt, retryable: true };
          setPending(attempt);
        }
        setMessage(
          attempt.committed
            ? 'Vault creation was acknowledged, but no vault is currently visible. Keep your recovery key and check again; do not start over.'
            : 'Vault creation could not be confirmed. Keep your recovery key; you may explicitly retry the same creation.',
        );
        return;
      }
      if (fresh.id !== attempt.id || !sameValue(fresh.bundle, attempt.bundle))
        throw new VaultChangedError();
      if (receipt) receipt.outcome = 'committed';
      inFlight.current = { kind: 'initialization', committed: true };
      attempt = { ...attempt, committed: true };
      setPending(attempt);
      await refresh(check, undefined, fresh);
      check();
      initializationReceipts.current.delete(identity);
      inFlight.current = null;
      attempt.secret.value = '';
      pendingSecret.current = null;
      setPending(null);
      setUnlocked(true);
      setMessage('Vault created and verified.');
    } catch (error) {
      check();
      if (
        error instanceof VaultChangedError ||
        (error instanceof ApiError && [401, 403].includes(error.status))
      )
        throw error;
      setMessage(
        (attempt.committed
          ? 'Vault created, but refresh failed. Keep your recovery key and check its status.'
          : 'Vault creation is uncertain and could not be checked. Keep your recovery key and check its status before retrying.') +
          recordRateLimit(error),
      );
    }
  }
  function checkLockedInitialization(retry = false) {
    const displayed = gate.current;
    if (running.current || !displayed) return;
    const { session } = displayed;
    const receipt = initializationReceipts.current.get(session.identity);
    if (!receipt) return;
    const retryKey = JSON.stringify([session.identity, receipt.id]);
    if (retry && initializationRetry !== retryKey) return;
    idleArmed.current = true;
    void run(async (check) => {
      const notice = (text: string) =>
        setInitializationNotice({ identity: session.identity, text });
      const fresh = await metadata(session, check.signal);
      check();
      if (initializationReceipts.current.get(session.identity) !== receipt) return;
      if (receipt.outcome === 'pending' || receipt.outcome === 'pending-unknown') {
        setInitializationRetry(null);
        notice(
          'The previous creation request is still in progress. Keep your previously saved recovery key and check again after it settles.',
        );
        return;
      }
      if (fresh) {
        setInitializationRetry(null);
        if (fresh.id === receipt.id && sameValue(fresh.bundle, receipt.bundle)) {
          initializationReceipts.current.delete(session.identity);
          notice(
            'The previously submitted vault was found. Unlock it with its current credentials and keep your previously saved recovery key.',
          );
        } else {
          notice(
            'A vault with different current metadata exists. The earlier creation outcome may be unconfirmed; keep the previously saved recovery key and unlock the current vault with its current credentials.',
          );
        }
        gate.current = { session, vaultId: fresh.id };
        setMeta(fresh);
        return;
      }
      if (receipt.outcome === 'committed') {
        setInitializationRetry(null);
        notice(
          'The creation was acknowledged, but no vault is currently visible. Keep your previously saved recovery key and check again; do not start over.',
        );
        return;
      }
      if (receipt.outcome === 'rejected') {
        initializationReceipts.current.delete(session.identity);
        setInitializationRetry(null);
        notice(
          'The creation request was rejected and no vault is currently visible. Keep your previously saved recovery key until you have verified your vault.',
        );
        return;
      }
      if (!retry) {
        setInitializationRetry(retryKey);
        notice(
          'No vault is currently visible, but the earlier request may still commit. Keep your previously saved recovery key. You may explicitly reissue only the same encrypted creation.',
        );
        return;
      }
      // Recheck immediately before this explicit replay; never generate a new candidate.
      setInitializationRetry(null);
      receipt.outcome = 'pending-unknown';
      notice(
        'The same encrypted creation request is in progress. Keep your previously saved recovery key and check its status after it settles.',
      );
      showInitializationReceipt(session.identity, receipt);
      try {
        await request(session, '/vault', { id: receipt.id, bundle: receipt.bundle }, 'POST');
        receipt.outcome = 'committed';
      } catch (error) {
        receipt.outcome = 'unknown';
        showInitializationReceipt(session.identity, receipt);
        check();
        if (
          error instanceof VaultChangedError ||
          (error instanceof ApiError && [401, 403].includes(error.status))
        )
          throw error;
        notice(
          'The reissue was not confirmed. The original may still commit. Keep your previously saved recovery key and check the creation status again.' +
            recordRateLimit(error),
        );
        return;
      }
      showInitializationReceipt(session.identity, receipt);
      check();
      notice(
        'The same creation was acknowledged. Keep your previously saved recovery key and check the current vault metadata before unlocking.',
      );
    });
  }
  async function reconcileWrapping(attempt: WrappingAttempt, check: Scope) {
    const current = currentBinding();
    const key = itemReceiptKey(current);
    const receipt = wrappingReceipts.current.get(key);
    if (receipt) attempt = { ...receipt.attempt, retryable: false };
    const pendingAtStart = !!receipt?.pending;
    try {
      const fresh = await metadata(current.session, check.signal);
      check();
      if (!fresh || fresh.id !== current.vaultId || fresh.id !== attempt.vaultId)
        throw new VaultChangedError();
      const proposed = sameWrapping(fresh, {
        ...attempt.base,
        wrappingVersion: attempt.expectedVersion + 1,
        bundle: attempt.bundle,
      });
      const base =
        attempt.base.wrappingVersion === attempt.expectedVersion &&
        sameWrapping(fresh, attempt.base);
      // A candidate is pinned only by the worker that generated it.
      const accepted = acceptedWrapping.current;
      const localProposal =
        accepted !== null &&
        proposed &&
        receipt?.generation === generation.current &&
        sameWrapping(accepted, attempt.base);
      if (!accepted || (!sameWrapping(fresh, accepted) && !localProposal)) {
        lock('Vault credentials changed. Unlock the current vault to check the credential change.');
        setMeta(fresh);
        return;
      }
      await client.current!.call({ op: 'decrypt', snapshot: { metadata: fresh, items: [] } });
      check();
      if (receipt && (pendingAtStart || receipt.pending)) {
        setWrappingAttempt({ ...receipt.attempt, retryable: false });
        setCredentialNotice(
          receipt.pending
            ? 'The previous credential request is still in progress. Keep both credentials and check again after it settles.'
            : 'The previous credential request settled during this check. Keep both credentials and check its current status again.',
        );
        return;
      }
      if (!base && !proposed) {
        const notice =
          attempt.outcome === 'committed'
            ? `The ${attempt.kind} change committed but was superseded by a later credential change. The new credential from this change may no longer work; verify the latest credentials before relying on them.`
            : attempt.outcome === 'rejected'
              ? `The ${attempt.kind} change was rejected. Another credential change occurred; verify the current credentials before trying again.`
              : `The ${attempt.kind} change is unconfirmed. It may have committed or another change may have intervened. Keep both old and new credentials; do not retry the change blindly.`;
        if (fresh.wrappingVersion > attempt.expectedVersion) {
          if (receipt && wrappingReceipts.current.get(key) === receipt)
            wrappingReceipts.current.delete(key);
          inFlight.current = null;
          setWrappingAttempt(null);
          setWrappingNeedsSync(false);
        } else {
          setWrappingAttempt({ ...attempt, retryable: false });
        }
        setCredentialNotice(notice, current);
        return;
      }
      if (proposed) {
        acceptedWrapping.current = fresh;
        const confirmed = { ...attempt, outcome: 'committed' as const, retryable: false };
        if (receipt) receipt.attempt = confirmed;
        inFlight.current = { kind: 'credential', committed: true, wrapping: receipt };
        setMeta(fresh);
        setWrappingAttempt(confirmed);
        setWrappingNeedsSync(true);
        try {
          // Confirmation of a wrapper does not synchronize concurrent item edits.
          await refresh(check, confirmed);
        } catch (error) {
          check();
          if (
            error instanceof VaultChangedError ||
            (error instanceof ApiError && [401, 403].includes(error.status))
          )
            throw error;
          setCredentialNotice(
            `The ${attempt.kind} change was confirmed, but vault refresh failed. Sync before making further credential changes.${recordRateLimit(error)}`,
          );
          return;
        }
        if (receipt && wrappingReceipts.current.get(key) === receipt)
          wrappingReceipts.current.delete(key);
        inFlight.current = null;
        setWrappingAttempt(null);
        setCredentialNotice('');
        setWrappingNeedsSync(false);
        setMessage(
          `Vault synchronized. The ${attempt.kind} change was confirmed. Keep your credentials safe.`,
        );
      } else if (attempt.outcome === 'committed') {
        setWrappingAttempt({ ...attempt, retryable: false });
        setCredentialNotice(
          `The ${attempt.kind} change was acknowledged, but the current metadata does not confirm it. Keep both credentials and check again.`,
        );
      } else {
        const retryable = { ...attempt, retryable: true };
        if (receipt) receipt.attempt = retryable;
        setWrappingAttempt(retryable);
        setCredentialNotice(
          attempt.outcome === 'rejected'
            ? `The ${attempt.kind} change was rejected. You may retry the same encrypted credential change safely.`
            : `The ${attempt.kind} change is unconfirmed. You may retry the same encrypted credential change safely. Keep both old and new credentials until it is confirmed.`,
        );
      }
    } catch (error) {
      check();
      if (
        error instanceof VaultChangedError ||
        (error instanceof ApiError && [401, 403].includes(error.status))
      )
        throw error;
      setCredentialNotice(
        (attempt.outcome === 'committed'
          ? `The ${attempt.kind} change committed, but its current status could not be read. Sync before making further credential changes.`
          : `The ${attempt.kind} change is unconfirmed and its status could not be read. Keep both old and new credentials and check again; do not retry blindly.`) +
          recordRateLimit(error),
      );
    }
  }
  async function changeWrapping(
    base: Metadata,
    bundle: Bundle,
    kind: WrappingAttempt['kind'],
    check: Scope,
    previous?: WrappingAttempt,
  ) {
    const current = currentBinding();
    if (base.id !== current.vaultId) throw new VaultChangedError();
    const key = itemReceiptKey(current);
    const saved = wrappingReceipts.current.get(key);
    if (saved?.pending) return;
    if (previous) {
      if (
        !saved ||
        !saved.attempt.retryable ||
        saved.attempt.expectedVersion !== base.wrappingVersion ||
        !sameWrapping(saved.attempt.base, base) ||
        saved.attempt.kind !== kind ||
        !sameValue(saved.attempt.bundle, bundle)
      )
        return;
      const fresh = await metadata(current.session, check.signal);
      check();
      if (!fresh || fresh.id !== current.vaultId) throw new VaultChangedError();
      if (!sameWrapping(fresh, saved.attempt.base)) {
        await reconcileWrapping(saved.attempt, check);
        return;
      }
      requireAcceptedWrapping(fresh);
    } else if (saved) {
      return;
    }
    const attempt: WrappingAttempt = {
      vaultId: current.vaultId,
      expectedVersion: base.wrappingVersion,
      bundle,
      kind,
      outcome: previous?.outcome === 'unknown' ? 'unknown' : undefined,
      base,
    };
    const receipt: WrappingReceipt = saved ?? {
      key,
      attempt,
      pending: false,
      generation: generation.current,
    };
    receipt.attempt = attempt;
    receipt.pending = true;
    wrappingReceipts.current.set(key, receipt);
    const mutation: InFlightMutation = { kind: 'credential', committed: false, wrapping: receipt };
    inFlight.current = mutation;
    setWrappingAttempt(attempt);
    setCredentialNotice(
      `The ${kind} change has been submitted. Keep both old and new credentials until it is confirmed.`,
    );
    try {
      await request(current.session, '/vault/wrappings', {
        vaultId: current.vaultId,
        expectedVersion: base.wrappingVersion,
        bundle,
      });
      receipt.pending = false;
      receipt.attempt = { ...attempt, outcome: 'committed', retryable: false };
      showWrappingReceipt(receipt);
      mutation.committed = true;
      if (inFlight.current !== mutation)
        setCredentialNotice(
          `The ${kind} change committed before locking. Verify the current credentials before relying on them; later changes may have occurred.`,
          current,
        );
      check();
      inFlight.current = mutation;
      setCredentialNotice(`The ${kind} change committed. Checking the vault now.`);
    } catch (error) {
      if (receipt.pending) {
        receipt.pending = false;
        receipt.attempt = {
          ...attempt,
          outcome:
            attempt.outcome === 'unknown' || writeOutcomeUnknown(error) ? 'unknown' : 'rejected',
          retryable: false,
        };
        showWrappingReceipt(receipt);
        if (inFlight.current !== mutation)
          setCredentialNotice(
            `The ${kind} request settled after locking. Keep both credentials and check its current status.`,
            current,
          );
      }
      check();
      if (
        error instanceof VaultChangedError ||
        (error instanceof ApiError && [401, 403].includes(error.status))
      )
        throw error;
      if (writeOutcomeUnknown(error) || (error instanceof ApiError && error.status === 409)) {
        const uncertain: WrappingAttempt = {
          ...attempt,
          outcome:
            attempt.outcome === 'unknown' || writeOutcomeUnknown(error) ? 'unknown' : 'rejected',
        };
        receipt.attempt = uncertain;
        setWrappingAttempt(uncertain);
        setCredentialNotice(
          uncertain.outcome === 'rejected'
            ? `The ${kind} change was rejected. Checking the current credentials before retrying.`
            : `The ${kind} change may have committed. Keep both old and new credentials until its status is verified; do not retry blindly.`,
        );
        await reconcileWrapping(uncertain, check);
        return;
      }
      if (attempt.outcome === 'unknown') {
        receipt.attempt = { ...attempt, retryable: true };
        setWrappingAttempt({ ...attempt, retryable: true });
        setCredentialNotice(
          `The retry was rejected, but the original ${kind} change may still commit. Keep both old and new credentials and check its status.${recordRateLimit(error)}`,
        );
        return;
      }
      if (wrappingReceipts.current.get(key) === receipt) wrappingReceipts.current.delete(key);
      inFlight.current = null;
      setWrappingAttempt(null);
      setCredentialNotice('');
      throw error;
    }
    if (receipt.generation !== generation.current) {
      lock('Vault credentials changed. Unlock the current vault to check the credential change.');
      return;
    }
    // The success response establishes commit even if the subsequent read fails.
    const committedMetadata = { ...base, bundle, wrappingVersion: base.wrappingVersion + 1 };
    acceptedWrapping.current = committedMetadata;
    setMeta(committedMetadata);
    const committed: WrappingAttempt = { ...attempt, outcome: 'committed' };
    receipt.attempt = committed;
    setWrappingAttempt(committed);
    try {
      const updated = await refresh(check, committed);
      if (wrappingReceipts.current.get(key) === receipt) wrappingReceipts.current.delete(key);
      inFlight.current = null;
      setWrappingAttempt(null);
      setWrappingNeedsSync(false);
      if (
        updated.snapshot.metadata.wrappingVersion !== base.wrappingVersion + 1 ||
        !sameValue(updated.snapshot.metadata.bundle, bundle)
      ) {
        setCredentialNotice(
          `The ${kind} change committed but was superseded by a later credential change. The new credential from this change may no longer work; verify the latest credentials before relying on them.`,
        );
      } else {
        setCredentialNotice('');
        setMessage(`The ${kind} was changed. Old backups retain their original credentials.`);
      }
    } catch (error) {
      check();
      if (
        error instanceof VaultChangedError ||
        (error instanceof ApiError && [401, 403].includes(error.status))
      )
        throw error;
      setWrappingNeedsSync(true);
      setCredentialNotice(
        `The ${kind} was changed, but vault refresh failed. Sync before making further credential changes. Old backups retain their original credentials.${recordRateLimit(error)}`,
      );
    }
  }
  async function reconcileImport(attempt: ImportAttempt, check: Scope) {
    const current = currentBinding();
    const key = itemReceiptKey(current);
    const saved = lockedImports.current.get(key);
    const active = inFlight.current?.import;
    const receipt =
      saved?.attempt.id === attempt.id
        ? saved
        : active?.key === key && active.attempt.id === attempt.id
          ? active
          : undefined;
    if (receipt) attempt = { ...attempt, ...receipt.attempt };
    const pendingAtStart = !!receipt?.pending;
    try {
      const expectedWrapping = await requireCurrentWrapping(current, check);
      const result = await refresh(check, undefined, expectedWrapping);
      check();
      const record = result.snapshot.items.find((item) => item.id === attempt.id);
      if (record?.version === 1 && sameValue(record.data, attempt.data)) {
        if (receipt && lockedImports.current.get(key) === receipt)
          lockedImports.current.delete(key);
        inFlight.current = null;
        setImportAttempt(null);
        setImportNotice(
          `Import stopped after ${attempt.confirmed + 1} confirmed entries. Inspect your vault before importing again; repeated imports create duplicates.`,
        );
      } else if (record && pendingAtStart) {
        setImportAttempt({ ...attempt, retryable: false });
        setImportNotice(
          `Import stopped after ${attempt.confirmed} confirmed entries. The last request is still in progress and its outcome is unconfirmed; check its status again.`,
        );
      } else if (record && !receipt?.committed) {
        const unresolved = { ...attempt, retryable: false, superseded: true };
        const retained = receipt ?? { key, attempt: unresolved, pending: false, committed: false };
        retained.attempt = unresolved;
        lockedImports.current.set(key, retained);
        inFlight.current = { kind: 'import', committed: false, import: retained };
        setImportAttempt(unresolved);
        setImportNotice(
          `Import stopped after ${attempt.confirmed} confirmed entries. A different record exists for the last item, so its outcome cannot be confirmed from the current vault. Check its status and inspect your vault before importing again.`,
        );
      } else if (record) {
        if (receipt && lockedImports.current.get(key) === receipt)
          lockedImports.current.delete(key);
        inFlight.current = null;
        setImportAttempt(null);
        setImportNotice(
          `Import stopped after ${attempt.confirmed + 1} confirmed entries. The last entry has since changed; inspect the vault before importing again.`,
        );
      } else if (receipt?.committed) {
        setImportAttempt({ ...attempt, retryable: false });
        setImportNotice(
          `Import stopped after ${attempt.confirmed + 1} confirmed entries. The last entry committed but is absent from this snapshot; check its status and inspect the vault before importing again.`,
        );
      } else if (
        result.snapshot.metadata.wrappingVersion > attempt.expectedWrappingVersion ||
        result.snapshot.items.length >= MAX_ITEMS
      ) {
        if (receipt && lockedImports.current.get(key) === receipt)
          lockedImports.current.delete(key);
        inFlight.current = null;
        setImportAttempt(null);
        setImportNotice(
          `Import stopped after ${attempt.confirmed} confirmed entries. The last entry was not imported because ${
            result.snapshot.metadata.wrappingVersion > attempt.expectedWrappingVersion
              ? 'vault credentials changed'
              : 'the vault reached its lifetime item capacity'
          }. Inspect your vault before importing again.`,
        );
      } else if (pendingAtStart) {
        setImportAttempt({ ...attempt, retryable: false });
        setImportNotice(
          `Import stopped after ${attempt.confirmed} confirmed entries. The last request is still in progress; check its status again before retrying.`,
        );
      } else {
        const retryable = { ...attempt, retryable: true };
        if (receipt) receipt.attempt = retryable;
        setImportAttempt(retryable);
        setImportNotice(
          `Import stopped after ${attempt.confirmed} confirmed entries. The last entry may still be in progress; you may retry the same encrypted item safely.`,
        );
      }
    } catch (error) {
      check();
      if (
        error instanceof VaultChangedError ||
        (error instanceof ApiError && [401, 403].includes(error.status))
      )
        throw error;
      setImportNotice(
        receipt?.committed
          ? `Import stopped after ${attempt.confirmed + 1} confirmed entries. The last entry committed, but refresh failed. Check its status before importing again.`
          : `Import stopped after ${attempt.confirmed} confirmed entries. The last entry may have committed, and refresh failed. Check its status before importing again.`,
        current,
        error,
      );
    }
  }
  async function retryImport(attempt: ImportAttempt, check: Scope) {
    if (!attempt.retryable) return;
    const current = currentBinding();
    const key = itemReceiptKey(current);
    const saved = lockedImports.current.get(key);
    const active = inFlight.current?.import;
    const receipt =
      saved?.attempt.id === attempt.id
        ? saved
        : active?.key === key && active.attempt.id === attempt.id
          ? active
          : { key, attempt, pending: false, committed: false };
    if (receipt.pending || receipt.committed) return;
    const pending = { ...attempt, retryable: false };
    setImportAttempt(pending);
    receipt.attempt = pending;
    receipt.pending = true;
    const mutation: InFlightMutation = { kind: 'import', committed: false, import: receipt };
    inFlight.current = mutation;
    try {
      await request(current.session, `/vault/items/${attempt.id}`, {
        vaultId: current.vaultId,
        expectedVersion: 0,
        expectedWrappingVersion: attempt.expectedWrappingVersion,
        data: attempt.data,
      });
      acknowledgeImport(receipt, mutation, current);
      check();
      await reconcileImport(pending, check);
    } catch (error) {
      if (receipt.pending) receipt.pending = false;
      check();
      if (
        error instanceof VaultChangedError ||
        (error instanceof ApiError && [401, 403].includes(error.status))
      )
        throw error;
      if (writeOutcomeUnknown(error) || (error instanceof ApiError && error.status === 409)) {
        await reconcileImport(pending, check);
        return;
      }
      receipt.attempt = { ...attempt, retryable: true };
      setImportAttempt({ ...attempt, retryable: true });
      setImportNotice(
        `The retry was rejected, but the original import entry may still commit. ${attempt.confirmed} earlier entries are confirmed; check its status.`,
        current,
        error,
      );
    }
  }
  async function reconcileItem(attempt: ItemAttempt, check: Scope) {
    const current = currentBinding();
    const key = itemReceiptKey(current);
    const saved = lockedItems.current.get(key);
    const receipt = saved?.attempt.id === attempt.id ? saved : undefined;
    const active = inFlight.current?.item;
    const tracked =
      receipt ?? (active?.key === key && active.attempt.id === attempt.id ? active : undefined);
    if (tracked) attempt = { ...attempt, ...tracked.attempt };
    const pendingAtStart = !!tracked?.pending;
    let result: RefreshResult;
    try {
      const expectedWrapping = await requireCurrentWrapping(current, check);
      result = await refresh(check, undefined, expectedWrapping);
    } catch (error) {
      check();
      if (
        error instanceof VaultChangedError ||
        (error instanceof ApiError && [401, 403].includes(error.status))
      )
        throw error;
      setItemAttempt(attempt);
      setMessage(
        (attempt.committed
          ? 'The change was saved, but refresh failed. Check its status before making another change.'
          : receipt
            ? 'The change could not be confirmed and refresh failed. Lock cleared the draft; check its status before retrying.'
            : 'The change could not be confirmed and refresh failed. Your draft is preserved; check its status before retrying.') +
          recordRateLimit(error),
      );
      return;
    }
    check();
    const decision = itemDecision(result.snapshot, attempt, pendingAtStart);
    if (decision === 'confirmed') {
      if (receipt) lockedItems.current.delete(receipt.key);
      inFlight.current = null;
      setItemAttempt(null);
      setDraft(attempt.data ? (result.rows.find((row) => row.id === attempt.id) ?? null) : null);
      setDirty(false);
      setMessage(
        attempt.data
          ? 'Entry saved. The stored encrypted record was verified.'
          : 'Entry deleted. The stored tombstone was verified.',
      );
      return;
    }
    if (decision === 'wrapping' || decision === 'capacity') {
      if (receipt) lockedItems.current.delete(receipt.key);
      inFlight.current = null;
      setItemAttempt(null);
      setMessage(
        decision === 'wrapping'
          ? 'The change was not saved: vault credentials changed before it could commit. Review the vault before saving again.'
          : 'The change was not saved: the vault has reached its lifetime item capacity.',
      );
      return;
    }
    if (decision === 'pending') {
      setItemAttempt({ ...attempt, retryable: false });
      setMessage(
        'The original save request is still in progress. Check its status again before retrying.',
      );
      return;
    }
    if (decision === 'superseded') {
      const unresolved = { ...attempt, retryable: false, superseded: true };
      const retained = tracked ?? { key, attempt: unresolved, pending: false };
      retained.attempt = unresolved;
      lockedItems.current.set(key, retained);
      inFlight.current = { kind: 'entry', committed: false, item: retained };
      setItemAttempt(unresolved);
      setMessage(
        'The change was not confirmed. The latest record cannot establish whether the earlier write committed; check its status and review the vault before retrying.',
      );
      return;
    }
    if (decision === 'review') {
      if (receipt) lockedItems.current.delete(receipt.key);
      inFlight.current = null;
      setItemAttempt(null);
      if (attempt.committed && attempt.data && !receipt) {
        setDraft((draft) =>
          draft?.id === attempt.id ? { ...draft, version: attempt.expectedVersion + 1 } : draft,
        );
        setDirty(true);
      }
      setMessage(
        attempt.committed
          ? 'The change was saved, but the vault has since changed. Review the latest version.'
          : attempt.rejected
            ? `The change was not confirmed because the write was rejected. ${receipt ? 'The lock cleared the draft. ' : ''}Review the latest entry before saving again.`
            : receipt
              ? 'The change was not confirmed. Review the latest entry; lock cleared the draft, and vault capacity may also have been reached.'
              : 'The change was not confirmed. Review the latest entry or save the draft as a new entry; vault capacity may also have been reached.',
      );
      return;
    }
    if (receipt) receipt.attempt = { ...receipt.attempt, retryable: true };
    setItemAttempt({ ...attempt, retryable: true });
    setMessage(
      'The change may still be in progress. You may retry the exact same encrypted write safely.',
    );
  }
  async function writeItem(attempt: ItemAttempt, check: Scope) {
    const current = currentBinding();
    setItemAttempt({ ...attempt, retryable: false });
    const receipt: ItemReceipt = {
      key: itemReceiptKey(current),
      attempt: {
        id: attempt.id,
        expectedVersion: attempt.expectedVersion,
        expectedWrappingVersion: attempt.expectedWrappingVersion,
        data: attempt.data,
        committed: attempt.committed,
        rejected: attempt.rejected,
        uncertain: attempt.uncertain,
        retryable: false,
      },
      pending: true,
    };
    if (lockedItems.current.has(receipt.key)) lockedItems.current.set(receipt.key, receipt);
    const mutation: InFlightMutation = { kind: 'entry', committed: false, item: receipt };
    inFlight.current = mutation;
    try {
      await request(current.session, `/vault/items/${attempt.id}`, {
        vaultId: current.vaultId,
        expectedVersion: attempt.expectedVersion,
        expectedWrappingVersion: attempt.expectedWrappingVersion,
        data: attempt.data,
      });
      receipt.pending = false;
      receipt.attempt.committed = true;
      mutation.committed = true;
      if (
        inFlight.current !== mutation &&
        lockedItems.current.get(receipt.key) === receipt &&
        binding.current &&
        itemReceiptKey(binding.current) === receipt.key
      )
        setItemAttempt({ ...receipt.attempt, retryable: false });
      check();
      const confirmed = { ...attempt, committed: true };
      setItemAttempt(confirmed);
      await reconcileItem(confirmed, check);
    } catch (error) {
      if (receipt.pending) {
        receipt.pending = false;
        receipt.attempt.uncertain = attempt.uncertain || writeOutcomeUnknown(error);
        receipt.attempt.rejected = !receipt.attempt.uncertain;
      }
      check();
      if (
        error instanceof VaultChangedError ||
        (error instanceof ApiError && [401, 403].includes(error.status))
      )
        throw error;
      if (!(error instanceof ApiError && error.status === 409) && !writeOutcomeUnknown(error)) {
        if (attempt.uncertain) {
          receipt.attempt.retryable = true;
          setItemAttempt({ ...attempt, retryable: true });
          setMessage(
            (lockedItems.current.get(receipt.key) === receipt
              ? 'The retry was rejected, but the original change may still commit. Lock cleared the draft; check its status.'
              : 'The retry was rejected, but the original change may still commit. Your draft is preserved; check its status.') +
              recordRateLimit(error),
          );
          return;
        }
        if (lockedItems.current.get(receipt.key) === receipt)
          lockedItems.current.delete(receipt.key);
        inFlight.current = null;
        setItemAttempt(null);
        throw error;
      }
      const uncertain = {
        ...attempt,
        retryable: false,
        uncertain: attempt.uncertain || writeOutcomeUnknown(error),
        rejected: !attempt.uncertain && error instanceof ApiError && error.status === 409,
      };
      receipt.attempt = {
        ...receipt.attempt,
        uncertain: uncertain.uncertain,
        rejected: uncertain.rejected,
      };
      setItemAttempt(uncertain);
      await reconcileItem(uncertain, check);
    }
  }
  function save(event: FormEvent) {
    event.preventDefault();
    if (
      running.current ||
      !draft ||
      !meta ||
      itemAttempt ||
      importAttempt ||
      wrappingAttempt ||
      wrappingNeedsSync ||
      conflict
    )
      return;
    const current = { id: draft.id, version: draft.version };
    const held: Sensitive = { entry: draft.entry };
    sensitive.current = held;
    void run(async (check) => {
      const bound = currentBinding();
      const encrypting = client.current!.call<Envelope>({
        op: 'encrypt',
        vaultId: bound.vaultId,
        id: current.id,
        version: current.version + 1,
        entry: entrySchema.parse({ ...held.entry!, updatedAt: new Date().toISOString() }),
      });
      held.entry = undefined;
      const data = await encrypting;
      check();
      await writeItem(
        {
          id: current.id,
          expectedVersion: current.version,
          expectedWrappingVersion: meta.wrappingVersion,
          data,
          committed: false,
        },
        check,
      );
    });
  }
  function remove() {
    if (
      !meta ||
      !draft ||
      !draft.version ||
      itemAttempt ||
      importAttempt ||
      wrappingAttempt ||
      wrappingNeedsSync ||
      conflict ||
      !window.confirm(
        'Permanently delete this entry from your active vault? Existing backups retain their copies.',
      )
    )
      return;
    const current = { id: draft.id, version: draft.version };
    void run(async (check) => {
      await writeItem(
        {
          id: current.id,
          expectedVersion: current.version,
          expectedWrappingVersion: meta.wrappingVersion,
          data: null,
          committed: false,
        },
        check,
      );
    });
  }
  function abandonItemTracking(attempt: ItemAttempt) {
    const current = binding.current;
    if (running.current || !unlocked || !current) return;
    const key = itemReceiptKey(current);
    const receipt = lockedItems.current.get(key);
    if (
      !receipt ||
      receipt.pending ||
      !receipt.attempt.superseded ||
      receipt.attempt.id !== attempt.id
    )
      return;
    if (
      !window.confirm(
        'Stop tracking this unconfirmed save? It may already have committed and later been changed or deleted. This does not undo anything or prove failure. Review the current vault before saving again.',
      )
    )
      return;
    if (
      binding.current !== current ||
      lockedItems.current.get(key) !== receipt ||
      receipt.pending ||
      !receipt.attempt.superseded ||
      receipt.attempt.id !== attempt.id
    )
      return;
    lockedItems.current.delete(key);
    if (inFlight.current?.item === receipt) inFlight.current = null;
    setItemAttempt(null);
    setMessage(
      'Stopped tracking the earlier save. Its outcome remains unconfirmed; review the current vault before saving again.',
    );
  }
  function abandonImportTracking(attempt: ImportAttempt) {
    const current = binding.current;
    if (running.current || !unlocked || !current) return;
    const key = itemReceiptKey(current);
    const receipt = lockedImports.current.get(key);
    if (
      !receipt ||
      receipt.pending ||
      !receipt.attempt.superseded ||
      receipt.attempt.id !== attempt.id
    )
      return;
    if (
      !window.confirm(
        'Stop tracking this unconfirmed import entry? It may already have committed and later been changed or deleted. This does not undo anything or prove failure. Inspect the vault before importing again; repeated imports can create duplicates.',
      )
    )
      return;
    if (
      binding.current !== current ||
      lockedImports.current.get(key) !== receipt ||
      receipt.pending ||
      !receipt.attempt.superseded ||
      receipt.attempt.id !== attempt.id
    )
      return;
    lockedImports.current.delete(key);
    if (inFlight.current?.import === receipt) inFlight.current = null;
    setImportAttempt(null);
    setImportNotice(
      `Stopped tracking the last import entry after ${attempt.confirmed} confirmed entries. Its outcome remains unconfirmed; inspect the vault before importing again.`,
      current,
    );
  }
  const currentRow = rows.find((row) => row.id === draft?.id);
  const currentRecord = encrypted?.items.find((item) => item.id === draft?.id);
  const conflict =
    !!draft && (currentRecord ? currentRecord.version !== draft.version : draft.version !== 0);
  const gateIdentity = gate.current?.session.identity;
  const gateInitialization = gateIdentity ? initializationReceipts.current.get(gateIdentity) : null;
  const folders = [...new Set(rows.map((row) => row.entry.folder).filter(Boolean))].sort();
  const filtered = rows
    .filter(({ entry }) => {
      if (filter === 'favorites' && !entry.favorite) return false;
      if (filter.startsWith('folder:') && entry.folder !== filter.slice(7)) return false;
      return [entry.name, entry.username, entry.url, entry.notes, entry.folder].some((value) =>
        value.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
      );
    })
    .sort((a, b) => a.entry.name.localeCompare(b.entry.name));

  return (
    <div className="app">
      {!sessionChecking && (
        <header className="topbar">
          <a className="brand" href="/" onClick={(event) => event.preventDefault()}>
            <Shield />
            <span>
              Vault<span className="brand-accent">Flare</span>
            </span>
          </a>
          <div className="top-actions">
            <span className="session">
              <span className={unlocked ? 'dot live' : 'dot'} />
              {unlocked ? 'Vault unlocked' : 'Vault locked'}
            </span>
            <button
              className="icon-button"
              aria-label="Toggle theme"
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            >
              {theme === 'dark' ? '☀' : '☾'}
            </button>
            {(unlocked || pending || busy) && (
              <button className="secondary small" onClick={() => lock()}>
                Lock vault
              </button>
            )}
          </div>
        </header>
      )}
      <div
        className={message ? 'notice' : undefined}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {message}
        {message && (
          <button aria-label="Dismiss message" onClick={() => setMessage('')}>
            ×
          </button>
        )}
      </div>
      {sessionChecking ? (
        <main className="gate">
          <p>Checking the authenticated vault session…</p>
        </main>
      ) : (
        <>
          {itemAttempt && unlocked && (
            <div className="notice" role="alert">
              {itemAttempt.committed
                ? 'The change was saved; refresh is required before another change.'
                : 'The change is unconfirmed. Do not retry it until its status has been checked.'}{' '}
              Entry ID: {itemAttempt.id}.
              <button
                className="secondary"
                disabled={busy}
                onClick={() => void run((check) => reconcileItem(itemAttempt, check))}
              >
                Check save status
              </button>
              {itemAttempt.retryable && (
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => void run((check) => writeItem(itemAttempt, check))}
                >
                  Retry save
                </button>
              )}
              {itemAttempt.superseded && (
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => abandonItemTracking(itemAttempt)}
                >
                  Stop tracking save
                </button>
              )}
            </div>
          )}
          {unlocked && importNotice && (
            <div className="notice" role="alert">
              {importNotice.message}
              {importNotice.retry}
              {importAttempt && unlocked && (
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => void run((check) => reconcileImport(importAttempt, check))}
                >
                  Check import status
                </button>
              )}
              {importAttempt?.retryable && unlocked && (
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => void run((check) => retryImport(importAttempt, check))}
                >
                  Retry import
                </button>
              )}
              {importAttempt?.superseded && (
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => abandonImportTracking(importAttempt)}
                >
                  Stop tracking import
                </button>
              )}
            </div>
          )}
          {unlocked && credentialNotice && (
            <div className="notice" role="alert">
              {credentialNotice}
              {wrappingAttempt && unlocked && (
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => void run((check) => reconcileWrapping(wrappingAttempt, check))}
                >
                  Check credential change
                </button>
              )}
              {wrappingAttempt?.retryable && unlocked && (
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() =>
                    void run((check) =>
                      changeWrapping(
                        wrappingAttempt.base,
                        wrappingAttempt.bundle,
                        wrappingAttempt.kind,
                        check,
                        wrappingAttempt,
                      ),
                    )
                  }
                >
                  Retry credential change
                </button>
              )}
            </div>
          )}
          {!unlocked ? (
            <main className="gate">
              <div className="gate-copy">
                <span className="eyebrow">YOUR SECRETS. YOUR CONTROL.</span>
                <h1>
                  A little peace
                  <br />
                  of mind.<span className="accent"> Locked in.</span>
                </h1>
                <p>
                  Your private corner of the internet. Encrypted in your browser, protected by your
                  master password.
                </p>
                <div className="security-note">
                  <Shield />
                  <span>
                    Client-side encryption
                    <br />
                    <small>Your master password stays on this device.</small>
                  </span>
                </div>
              </div>
              <section className="gate-card">
                <div className="vault-symbol">
                  <Shield />
                </div>
                {initializationNotice && initializationNotice.identity === gateIdentity && (
                  <p className="warning" role="alert">
                    {initializationNotice.text}
                  </p>
                )}
                {pending ? (
                  <>
                    <h2>Save your recovery key</h2>
                    <p>
                      This key can decrypt your vault. Store it somewhere safe outside VaultFlare.
                    </p>
                    <code className="recovery-secret">{pending.secret.value}</code>
                    <p className="warning">
                      Without your master password or recovery key, your data is permanently lost.
                    </p>
                    {pending.uncertain && (
                      <p className="warning" role="alert">
                        Vault creation is unconfirmed and may still commit. Keep this recovery key
                        and check the creation status before starting over.
                      </p>
                    )}
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        const candidate = pending;
                        void run((check) => finishInitialize(candidate, check));
                      }}
                    >
                      <label className="check">
                        <input type="checkbox" required />I saved my recovery key securely.
                      </label>
                      <button disabled={busy} className="primary">
                        {busy
                          ? 'Checking vault…'
                          : pending.submitted
                            ? 'Check creation status'
                            : 'Create my vault'}
                      </button>
                      {pending.retryable && (
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() =>
                            void run((check) => finishInitialize(pending, check, true))
                          }
                        >
                          Retry vault creation
                        </button>
                      )}
                    </form>
                  </>
                ) : meta === null && gateInitialization ? (
                  <>
                    <h2>Check previous vault creation</h2>
                    <p>
                      Lock cleared the recovery key from this page. Keep the key you previously
                      saved; the earlier request may still create this vault. Do not start over.
                    </p>
                    <p>
                      {gateInitialization.outcome === 'pending' ||
                      gateInitialization.outcome === 'pending-unknown'
                        ? 'The creation request is still in progress.'
                        : 'The request has settled; check the current vault metadata.'}
                    </p>
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() => checkLockedInitialization()}
                    >
                      Check creation status
                    </button>
                    {initializationRetry ===
                      JSON.stringify([gateIdentity, gateInitialization.id]) && (
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() => checkLockedInitialization(true)}
                      >
                        Retry vault creation
                      </button>
                    )}
                  </>
                ) : meta === undefined ? (
                  <>
                    <h2>Connect to your vault</h2>
                    <p>{busy ? 'Connecting…' : 'Checking your authenticated session.'}</p>
                    <button className="primary" onClick={() => window.location.reload()}>
                      Reload and sign in
                    </button>
                  </>
                ) : meta ? (
                  <>
                    <h2>Welcome back</h2>
                    <p>Unlock your vault to pick up where you left off.</p>
                    <form onSubmit={submitUnlock}>
                      <Field
                        title="Master password or recovery key"
                        name="credential"
                        type="password"
                        required
                      />
                      <label className="check">
                        <input name="recovery" type="checkbox" />
                        Use recovery key
                      </label>
                      <button className="primary" disabled={busy}>
                        {busy ? 'Unlocking securely…' : 'Unlock vault →'}
                      </button>
                    </form>
                    <p className="fine">Auto-locks after 5 minutes of inactivity.</p>
                  </>
                ) : (
                  <>
                    <h2>Make yourself at home</h2>
                    <p>One strong master password. A safer place for everything else.</p>
                    <form onSubmit={submitInitialize}>
                      <Field
                        title="Master password"
                        name="password"
                        type="password"
                        required
                        minLength={14}
                      />
                      <Field
                        title="Confirm master password"
                        name="confirm"
                        type="password"
                        required
                        minLength={14}
                      />
                      <p className="fine">Use a unique passphrase of at least 14 characters.</p>
                      <button disabled={busy} className="primary">
                        {busy ? 'Preparing encryption…' : 'Set up your vault →'}
                      </button>
                    </form>
                  </>
                )}
              </section>
              <footer className="gate-footer">
                Self-hosted. Privately yours. <span>VaultFlare · experimental v0.1</span>
              </footer>
            </main>
          ) : (
            <div className="workspace">
              <aside className="sidebar">
                <span className="eyebrow">YOUR WORKSPACE</span>
                <nav aria-label="Vault navigation">
                  <button
                    className={view === 'vault' && filter === 'all' ? 'nav active' : 'nav'}
                    onClick={() => {
                      setView('vault');
                      setFilter('all');
                    }}
                  >
                    ▤ <span>All entries</span>
                    <small>{rows.length}</small>
                  </button>
                  <button
                    className={view === 'vault' && filter === 'favorites' ? 'nav active' : 'nav'}
                    onClick={() => {
                      setView('vault');
                      setFilter('favorites');
                    }}
                  >
                    ☆ <span>Favorites</span>
                    <small>{rows.filter((row) => row.entry.favorite).length}</small>
                  </button>
                </nav>
                <span className="eyebrow folder-title">FOLDERS</span>
                {folders.length ? (
                  folders.map((folder) => (
                    <button
                      key={folder}
                      className={filter === `folder:${folder}` ? 'nav active' : 'nav'}
                      onClick={() => {
                        setView('vault');
                        setFilter(`folder:${folder}`);
                      }}
                    >
                      ▱ <span>{folder}</span>
                    </button>
                  ))
                ) : (
                  <p className="fine">Add a folder inside an entry.</p>
                )}
                <div className="sidebar-bottom">
                  <button
                    className={view === 'generator' ? 'nav active' : 'nav'}
                    onClick={() => setView('generator')}
                  >
                    ✳ <span>Password generator</span>
                  </button>
                  <button
                    className={view === 'settings' ? 'nav active' : 'nav'}
                    onClick={() => setView('settings')}
                  >
                    ⚙ <span>Vault settings</span>
                  </button>
                  <div className="privacy-card">
                    <Shield />
                    <strong>Private by design</strong>
                    <p>Only encrypted vault data leaves your browser.</p>
                  </div>
                </div>
              </aside>
              <main className="content">
                <div className="page-heading">
                  <div>
                    <span className="eyebrow">A SAFER EVERYDAY</span>
                    <h1>
                      {view === 'generator'
                        ? 'Password generator'
                        : view === 'settings'
                          ? 'Vault settings'
                          : filter === 'favorites'
                            ? 'Your favorites'
                            : filter.startsWith('folder:')
                              ? filter.slice(7)
                              : 'Your vault'}
                    </h1>
                    <p>
                      {view === 'vault'
                        ? `${rows.length} credentials, one private home.`
                        : 'Simple tools. Stronger security.'}
                    </p>
                  </div>
                  <div className="heading-actions">
                    <button
                      disabled={busy}
                      className="secondary"
                      onClick={() => {
                        void run(async (check) => {
                          if (itemAttempt) {
                            await reconcileItem(itemAttempt, check);
                          } else if (importAttempt) {
                            await reconcileImport(importAttempt, check);
                          } else if (wrappingAttempt) {
                            await reconcileWrapping(wrappingAttempt, check);
                          } else {
                            await refresh(check);
                            if (wrappingNeedsSync) {
                              inFlight.current = null;
                              setWrappingNeedsSync(false);
                              setCredentialNotice('');
                            }
                            setMessage('Vault synchronized. Any unsaved draft is preserved.');
                          }
                        });
                      }}
                    >
                      ↻ Sync
                    </button>
                    {view === 'vault' && (
                      <button
                        className="primary"
                        disabled={busy}
                        onClick={() => {
                          choose({ id: crypto.randomUUID(), version: 0, entry: emptyEntry() });
                        }}
                      >
                        + New entry
                      </button>
                    )}
                  </div>
                </div>
                {view === 'vault' && (
                  <>
                    <div className="search-bar">
                      <span aria-hidden="true">⌕</span>
                      <input
                        aria-label="Search vault"
                        placeholder="Search your vault…"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                      />
                      <kbd>LOCAL SEARCH</kbd>
                    </div>
                    <div className="vault-grid">
                      <section className="entry-list" aria-label="Vault entries">
                        <div className="list-heading">
                          <span>ENTRY</span>
                          <span>{filtered.length} items</span>
                        </div>
                        {filtered.length ? (
                          filtered.map((row) => (
                            <button
                              key={row.id}
                              className={draft?.id === row.id ? 'entry-row selected' : 'entry-row'}
                              onClick={() => choose(row)}
                            >
                              <span className="entry-avatar">
                                {row.entry.name.slice(0, 1).toUpperCase()}
                              </span>
                              <span className="entry-title">
                                <strong>{row.entry.name}</strong>
                                <small>
                                  {row.entry.username || row.entry.url || 'Login credential'}
                                </small>
                              </span>
                              {row.entry.favorite && <span className="star">★</span>}
                              <span className="entry-arrow">›</span>
                            </button>
                          ))
                        ) : (
                          <div className="empty">
                            <span>◇</span>
                            <h3>{query ? 'No matches yet' : 'A fresh start'}</h3>
                            <p>
                              {query
                                ? 'Try another name, username, or folder.'
                                : 'Add your first login and give it a safer home.'}
                            </p>
                          </div>
                        )}
                      </section>
                      <section className="detail">
                        {draft ? (
                          <form onSubmit={save} key={draft.id}>
                            <div className="detail-heading">
                              <div>
                                <span className="eyebrow">
                                  {draft.version ? 'LOGIN DETAILS' : 'NEW LOGIN'}
                                </span>
                                <h2>{draft.entry.name || 'Untitled entry'}</h2>
                              </div>
                              <button
                                type="button"
                                className={draft.entry.favorite ? 'favorite selected' : 'favorite'}
                                aria-label="Toggle favorite"
                                onClick={() => update('favorite', !draft.entry.favorite)}
                              >
                                {draft.entry.favorite ? '★' : '☆'}
                              </button>
                            </div>
                            {conflict && (
                              <div className="conflict">
                                <strong>A newer version exists.</strong>
                                <p>
                                  {itemAttempt?.superseded
                                    ? 'The earlier save remains unconfirmed. Load the latest entry to discard the draft and stop checking the earlier save.'
                                    : 'Your draft is preserved. Review the latest entry or save this draft as a separate entry.'}
                                </p>
                                {currentRow && (
                                  <button
                                    type="button"
                                    className="secondary"
                                    disabled={
                                      busy ||
                                      (!!itemAttempt &&
                                        (!itemAttempt.superseded ||
                                          itemAttempt.id !== currentRow.id))
                                    }
                                    onClick={() => {
                                      if (running.current) return;
                                      if (itemAttempt) {
                                        const current = binding.current;
                                        if (!current) return;
                                        const key = itemReceiptKey(current);
                                        const receipt = lockedItems.current.get(key);
                                        if (
                                          !receipt?.attempt.superseded ||
                                          receipt.pending ||
                                          receipt.attempt.id !== currentRow.id
                                        )
                                          return;
                                        lockedItems.current.delete(key);
                                        inFlight.current = null;
                                        setItemAttempt(null);
                                        setMessage(
                                          'Loaded the latest entry. The earlier save remains unconfirmed.',
                                        );
                                      }
                                      setDraft(currentRow);
                                      setDirty(false);
                                    }}
                                  >
                                    Load latest
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="secondary"
                                  disabled={busy || !!itemAttempt}
                                  onClick={() => {
                                    setDraft({ ...draft, id: crypto.randomUUID(), version: 0 });
                                    setDirty(true);
                                  }}
                                >
                                  Save as new entry
                                </button>
                              </div>
                            )}
                            <fieldset disabled={busy || !!itemAttempt}>
                              <label>
                                Entry name
                                <input
                                  value={draft.entry.name}
                                  required
                                  maxLength={200}
                                  onChange={(e) => update('name', e.target.value)}
                                />
                              </label>
                              <label>
                                Username
                                <div className="input-action">
                                  <input
                                    aria-label="Username"
                                    value={draft.entry.username}
                                    maxLength={500}
                                    autoComplete="off"
                                    onChange={(e) => update('username', e.target.value)}
                                  />
                                  <button
                                    type="button"
                                    aria-label="Copy username"
                                    onClick={() => {
                                      void copy(draft.entry.username);
                                    }}
                                  >
                                    Copy
                                  </button>
                                </div>
                              </label>
                              <label>
                                Password
                                <div className="input-action">
                                  <input
                                    aria-label="Password"
                                    type={showPassword ? 'text' : 'password'}
                                    value={draft.entry.password}
                                    maxLength={2000}
                                    autoComplete="new-password"
                                    onChange={(e) => update('password', e.target.value)}
                                  />
                                  <button
                                    type="button"
                                    aria-label="Toggle password visibility"
                                    onClick={() => setShowPassword(!showPassword)}
                                  >
                                    {showPassword ? 'Hide' : 'Show'}
                                  </button>
                                  <button
                                    type="button"
                                    aria-label="Copy password"
                                    onClick={() => {
                                      void copy(draft.entry.password);
                                    }}
                                  >
                                    Copy
                                  </button>
                                </div>
                              </label>
                              <button
                                type="button"
                                className="text-button"
                                onClick={() => {
                                  try {
                                    update('password', generatePassword(generator));
                                  } catch (error) {
                                    setMessage(errorText(error));
                                  }
                                }}
                              >
                                ✳ Generate a strong password
                              </button>
                              <label>
                                Website URL
                                <input
                                  value={draft.entry.url}
                                  type="url"
                                  placeholder="https://example.com"
                                  maxLength={2000}
                                  onChange={(e) => update('url', e.target.value)}
                                />
                              </label>
                              <label>
                                Folder
                                <input
                                  aria-label="Folder"
                                  value={draft.entry.folder}
                                  maxLength={100}
                                  list="folders"
                                  onChange={(e) => update('folder', e.target.value)}
                                />
                                <datalist id="folders">
                                  {folders.map((folder) => (
                                    <option key={folder}>{folder}</option>
                                  ))}
                                </datalist>
                              </label>
                              <label>
                                Notes
                                <textarea
                                  aria-label="Notes"
                                  value={draft.entry.notes}
                                  rows={4}
                                  maxLength={5000}
                                  onChange={(e) => update('notes', e.target.value)}
                                />
                              </label>
                              <div className="form-actions">
                                <button
                                  className="primary"
                                  disabled={Boolean(
                                    conflict ||
                                    itemAttempt ||
                                    importAttempt ||
                                    wrappingAttempt ||
                                    wrappingNeedsSync,
                                  )}
                                >
                                  {busy ? 'Saving…' : 'Save entry'}
                                </button>
                                {draft.version > 0 && (
                                  <button type="button" className="danger" onClick={remove}>
                                    Delete
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="secondary"
                                  onClick={() => choose(null)}
                                >
                                  Close
                                </button>
                              </div>
                            </fieldset>
                            <p className="fine">
                              {dirty ? 'Unsaved changes · ' : ''}
                              {draft.version
                                ? `Version ${draft.version} · Updated ${new Date(draft.entry.updatedAt).toLocaleDateString()}`
                                : 'Encrypted before it leaves this browser.'}
                            </p>
                          </form>
                        ) : (
                          <div className="empty detail-empty">
                            <Shield />
                            <h3>A space for your secrets</h3>
                            <p>
                              Select an entry to view its details,
                              <br />
                              or add something new.
                            </p>
                          </div>
                        )}
                      </section>
                    </div>
                    <p className="below-vault">
                      ⌁ Search, folders, and favorites stay encrypted on the server. Clipboard
                      clearing is best effort.
                    </p>
                  </>
                )}
                {view === 'generator' && (
                  <section className="tool-card">
                    <span className="eyebrow">MAKE IT UNGUESSABLE</span>
                    <h2>Stronger by chance.</h2>
                    <p>A fresh password generated with your browser’s secure random source.</p>
                    <output className="generated">
                      {generated || 'Your next strong password'}
                    </output>
                    <label>
                      Password length
                      <input
                        type="number"
                        min={8}
                        max={128}
                        value={generator.length}
                        onChange={(e) =>
                          setGenerator({ ...generator, length: Number(e.target.value) })
                        }
                      />
                    </label>
                    <div className="check-grid">
                      {(['uppercase', 'lowercase', 'numbers', 'symbols'] as const).map((name) => (
                        <label className="check" key={name}>
                          <input
                            type="checkbox"
                            checked={generator[name]}
                            onChange={(e) =>
                              setGenerator({ ...generator, [name]: e.target.checked })
                            }
                          />
                          {name}
                        </label>
                      ))}
                    </div>
                    <div className="form-actions">
                      <button
                        className="primary"
                        onClick={() => {
                          try {
                            setGenerated(generatePassword(generator));
                          } catch (error) {
                            setMessage(errorText(error));
                          }
                        }}
                      >
                        Generate password
                      </button>
                      <button
                        className="secondary"
                        disabled={!generated}
                        onClick={() => {
                          void copy(generated);
                        }}
                      >
                        Copy password
                      </button>
                    </div>
                  </section>
                )}
                {view === 'settings' && (
                  <div className="settings-grid">
                    <section className="tool-card">
                      <h2>Encrypted backups</h2>
                      <p>
                        Keep an independent copy. Your export stays encrypted and requires the
                        credentials valid when it was created.
                      </p>
                      <button
                        className="secondary"
                        disabled={busy || !encrypted}
                        onClick={() => {
                          void run(async (check) => {
                            const current = currentBinding();
                            const fresh = await snapshot(
                              current.session,
                              current.vaultId,
                              check,
                              check.signal,
                            );
                            check();
                            requireAcceptedWrapping(fresh.metadata);
                            await client.current!.call({ op: 'decrypt', snapshot: fresh });
                            check();
                            const text = await client.current!.call<string>({
                              op: 'export',
                              snapshot: fresh,
                            });
                            check();
                            const url = URL.createObjectURL(
                              new Blob([text], { type: 'application/json' }),
                            );
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = `vaultflare-${new Date().toISOString().slice(0, 10)}.vaultflare`;
                            a.click();
                            setTimeout(() => URL.revokeObjectURL(url), 1000);
                            setMessage(
                              'Encrypted backup downloaded. Test restoring it before relying on it.',
                            );
                          });
                        }}
                      >
                        Download encrypted backup
                      </button>
                      <hr />
                      <h3>Import a backup</h3>
                      <p className="fine">
                        Adds entries with new IDs. Existing entries stay in place; repeated imports
                        create duplicates. A network interruption may leave a partial import.
                      </p>
                      <form
                        onSubmit={(event) => {
                          event.preventDefault();
                          if (
                            running.current ||
                            importAttempt ||
                            itemAttempt ||
                            wrappingAttempt ||
                            wrappingNeedsSync
                          )
                            return;
                          const data = new FormData(event.currentTarget);
                          const file = data.get('backup') as File;
                          const held: Sensitive = { credential: String(data.get('credential')) };
                          data.delete('credential');
                          sensitive.current = held;
                          const recovery = data.get('recovery') === 'on';
                          event.currentTarget.reset();
                          void run(async (check) => {
                            if (!file || file.size > 32_000_000)
                              throw new Error('Choose a backup smaller than 32 MB');
                            const text = await file.text();
                            check();
                            const importing = client.current!.call<Entry[]>({
                              op: 'import',
                              text,
                              credential: held.credential!,
                              recovery,
                            });
                            held.credential = undefined;
                            held.entries = await importing;
                            check();
                            const current = currentBinding();
                            const expectedWrappingVersion = meta!.wrappingVersion;
                            let count = 0;
                            for (
                              let index = 0;
                              held.entries && index < held.entries.length;
                              index++
                            ) {
                              const id = crypto.randomUUID();
                              let data: Envelope;
                              try {
                                data = await client.current!.call<Envelope>({
                                  op: 'encrypt',
                                  vaultId: current.vaultId,
                                  id,
                                  version: 1,
                                  entry: held.entries[index],
                                });
                                check();
                              } catch (error) {
                                check();
                                inFlight.current = null;
                                setImportNotice(
                                  `Import stopped after ${count} confirmed entries. Inspect your vault before importing again. ${errorText(error)}`,
                                );
                                return;
                              }
                              const attempt: ImportAttempt = {
                                id,
                                data,
                                confirmed: count,
                                expectedWrappingVersion,
                              };
                              const receipt: ImportReceipt = {
                                key: itemReceiptKey(current),
                                attempt,
                                pending: true,
                                committed: false,
                              };
                              const mutation: InFlightMutation = {
                                kind: 'import',
                                committed: false,
                                import: receipt,
                              };
                              inFlight.current = mutation;
                              try {
                                await request(current.session, `/vault/items/${id}`, {
                                  vaultId: current.vaultId,
                                  expectedVersion: 0,
                                  expectedWrappingVersion,
                                  data,
                                });
                                acknowledgeImport(receipt, mutation, current);
                                check();
                                count++;
                              } catch (error) {
                                if (receipt.pending) receipt.pending = false;
                                check();
                                if (
                                  error instanceof VaultChangedError ||
                                  (error instanceof ApiError && [401, 403].includes(error.status))
                                )
                                  throw error;
                                if (writeOutcomeUnknown(error)) {
                                  setImportAttempt(attempt);
                                  setImportNotice(
                                    `Import stopped after ${count} confirmed entries. The last entry may have committed; check its status before importing again.`,
                                  );
                                  await reconcileImport(attempt, check);
                                } else {
                                  inFlight.current = null;
                                  setImportNotice(
                                    `Import stopped after ${count} confirmed entries. The last request was rejected. Inspect your vault before importing again.`,
                                    current,
                                    error,
                                  );
                                  try {
                                    await refresh(check, undefined, meta!);
                                  } catch (refreshError) {
                                    check();
                                    if (
                                      refreshError instanceof VaultChangedError ||
                                      (refreshError instanceof ApiError &&
                                        [401, 403].includes(refreshError.status))
                                    )
                                      throw refreshError;
                                    if (
                                      refreshError instanceof ApiError &&
                                      refreshError.status === 429
                                    )
                                      setImportNotice(
                                        `Import stopped after ${count} confirmed entries. The last request was rejected. Inspect your vault before importing again.`,
                                        current,
                                        refreshError,
                                      );
                                  }
                                }
                                return;
                              }
                            }
                            try {
                              await refresh(check, undefined, meta!);
                              inFlight.current = null;
                              setImportNotice('');
                              setMessage(
                                `Imported ${count} entries. Existing entries were preserved.`,
                              );
                            } catch (error) {
                              check();
                              if (
                                error instanceof VaultChangedError ||
                                (error instanceof ApiError && [401, 403].includes(error.status))
                              )
                                throw error;
                              const receipt = inFlight.current?.import;
                              if (receipt)
                                setImportAttempt({ ...receipt.attempt, retryable: false });
                              else inFlight.current = null;
                              setImportNotice(
                                `Imported ${count} confirmed entries, but refresh failed. Sync and inspect your vault before importing again.`,
                                current,
                                error,
                              );
                            }
                          });
                        }}
                      >
                        <label>
                          Encrypted backup file
                          <input
                            name="backup"
                            type="file"
                            accept=".vaultflare,application/json"
                            required
                          />
                        </label>
                        <Field
                          title="Backup master password or recovery key"
                          name="credential"
                          type="password"
                          required
                        />
                        <label className="check">
                          <input name="recovery" type="checkbox" />
                          Use backup recovery key
                        </label>
                        <button
                          className="primary"
                          disabled={
                            busy ||
                            !!importAttempt ||
                            !!itemAttempt ||
                            !!wrappingAttempt ||
                            wrappingNeedsSync
                          }
                        >
                          Validate and import
                        </button>
                      </form>
                    </section>
                    <section className="tool-card">
                      <h2>Vault credentials</h2>
                      <p>
                        Change your master password by rewrapping the vault key. Your entries stay
                        encrypted.
                      </p>
                      <form
                        onSubmit={(event) => {
                          event.preventDefault();
                          if (
                            running.current ||
                            wrappingAttempt ||
                            wrappingNeedsSync ||
                            itemAttempt ||
                            importAttempt
                          )
                            return;
                          const data = new FormData(event.currentTarget);
                          const held: Sensitive = {
                            credential: String(data.get('credential')),
                            password: String(data.get('password')),
                          };
                          const recovery = data.get('recovery') === 'on';
                          if (held.password !== data.get('confirm')) {
                            setMessage('New master passwords do not match.');
                            return;
                          }
                          data.delete('credential');
                          data.delete('password');
                          data.delete('confirm');
                          sensitive.current = held;
                          event.currentTarget.reset();
                          void run(async (check) => {
                            const current = currentBinding();
                            const base = await metadata(current.session, check.signal);
                            check();
                            if (!base || base.id !== current.vaultId) throw new VaultChangedError();
                            const rotating = client.current!.call<Bundle>({
                              op: 'rotate',
                              bundle: base.bundle,
                              vaultId: base.id,
                              credential: held.credential!,
                              password: held.password!,
                              recovery,
                            });
                            held.credential = undefined;
                            held.password = undefined;
                            const bundle = await rotating;
                            check();
                            await changeWrapping(base, bundle, 'master password', check);
                          });
                        }}
                      >
                        <Field
                          title="Current master password or recovery key"
                          name="credential"
                          type="password"
                          required
                        />
                        <label className="check">
                          <input name="recovery" type="checkbox" />
                          Use recovery key
                        </label>
                        <Field
                          title="New master password"
                          name="password"
                          type="password"
                          minLength={14}
                          required
                        />
                        <Field
                          title="Confirm new master password"
                          name="confirm"
                          type="password"
                          minLength={14}
                          required
                        />
                        <button
                          className="primary"
                          disabled={
                            busy ||
                            !!wrappingAttempt ||
                            wrappingNeedsSync ||
                            !!itemAttempt ||
                            !!importAttempt
                          }
                        >
                          Change master password
                        </button>
                      </form>
                      <hr />
                      <h3>Replace recovery key</h3>
                      <p className="fine">
                        Your new key is displayed once. Save it before leaving this page. Old
                        backups retain their original recovery keys.
                      </p>
                      <form
                        onSubmit={(event) => {
                          event.preventDefault();
                          if (
                            running.current ||
                            wrappingAttempt ||
                            wrappingNeedsSync ||
                            itemAttempt ||
                            importAttempt
                          )
                            return;
                          const data = new FormData(event.currentTarget);
                          const held: Sensitive = { credential: String(data.get('credential')) };
                          data.delete('credential');
                          sensitive.current = held;
                          const recovery = data.get('recovery') === 'on';
                          event.currentTarget.reset();
                          void run(async (check) => {
                            const current = currentBinding();
                            const base = await metadata(current.session, check.signal);
                            check();
                            if (!base || base.id !== current.vaultId) throw new VaultChangedError();
                            const recovering = client.current!.call<{
                              bundle: Bundle;
                              recoverySecret: string;
                            }>({
                              op: 'recover',
                              bundle: base.bundle,
                              vaultId: base.id,
                              credential: held.credential!,
                              recovery,
                            });
                            held.credential = undefined;
                            const result = await recovering;
                            check();
                            // Display before committing so a lost response cannot silently discard the only copy.
                            const accepted = window.confirm(
                              `Save this new recovery key securely before continuing:\n\n${result.recoverySecret}\n\nConfirm only after saving it. Cancel does not submit this change.`,
                            );
                            result.recoverySecret = '';
                            if (!accepted) return;
                            check();
                            await changeWrapping(base, result.bundle, 'recovery key', check);
                          });
                        }}
                      >
                        <Field
                          title="Current master password or recovery key"
                          name="credential"
                          type="password"
                          required
                        />
                        <label className="check">
                          <input name="recovery" type="checkbox" />
                          Use current recovery key
                        </label>
                        <button
                          className="secondary"
                          disabled={
                            busy ||
                            !!wrappingAttempt ||
                            wrappingNeedsSync ||
                            !!itemAttempt ||
                            !!importAttempt
                          }
                        >
                          Prepare new recovery key
                        </button>
                      </form>
                      <p className="warning">
                        Losing both credentials permanently loses your data. Changing credentials
                        does not revoke a stolen vault key or old backups.
                      </p>
                    </section>
                  </div>
                )}
              </main>
            </div>
          )}
        </>
      )}
    </div>
  );
}
