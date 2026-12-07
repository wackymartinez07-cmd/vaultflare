import type { EncryptedRecord, Entry, Metadata, Session, Snapshot } from '../shared/protocol';
import { IDLE_MS, sameWrapping } from '../shared/vault-binding';
import { ApiError, VaultChangedError } from '../src/api';
import { withVault, type VaultConnection } from './connection';
import { openCrypto } from './crypto-connection';
import type { Label, LocalCrypto } from './crypto-contract';
import { requireEpoch } from './guards';

export type Scope = { epoch: number; signal: AbortSignal; check(): void };
type Binding = { origin: string; session: Session; metadata: Metadata };
export type VaultAccess = {
  connection: VaultConnection;
  binding: Binding;
  scope: Scope;
  host: LocalCrypto;
};
export type VaultView = { unlocked: boolean; reason: string; epoch: number; expires: number };
export class Vault {
  private epoch = 0;
  private controller = new AbortController();
  private timer?: number;
  private wall = 0;
  private monotonic = 0;
  private opening = false;
  private host?: LocalCrypto;
  private binding?: Binding;
  private reason = '';
  private index: Label[] = [];
  private rows = new Map<string, EncryptedRecord>();
  constructor(private readonly changed: () => void) {}

  lock(reason = 'Vault locked.') {
    this.epoch++;
    this.controller.abort();
    this.controller = new AbortController();
    globalThis.clearTimeout(this.timer);
    this.wall = this.monotonic = 0;
    this.binding = undefined;
    this.rows.clear();
    this.index = [];
    this.host?.close();
    this.host = undefined;
    this.reason = reason;
    this.changed();
  }
  view(): VaultView {
    this.expire();
    return {
      unlocked: !!this.binding,
      reason: this.reason,
      epoch: this.epoch,
      expires: this.binding ? this.wall + IDLE_MS : 0,
    };
  }
  private expire() {
    if (
      (this.opening || this.binding) &&
      this.wall &&
      Math.max(Date.now() - this.wall, performance.now() - this.monotonic) >= IDLE_MS
    )
      this.lock('Locked after five minutes of inactivity.');
  }
  private touch() {
    this.wall = Date.now();
    this.monotonic = performance.now();
    globalThis.clearTimeout(this.timer);
    this.timer = globalThis.setTimeout(() => this.expire(), IDLE_MS) as unknown as number;
  }
  scope(activity = false): Scope {
    this.expire();
    if (!this.binding || !this.host) throw new Error('Unlock Vaultflare first.');
    if (activity) this.touch();
    return this.guard();
  }
  private guard(): Scope {
    const epoch = this.epoch;
    const signal = this.controller.signal;
    return {
      epoch,
      signal,
      check: () => {
        this.expire();
        requireEpoch(epoch, this.epoch, signal);
      },
    };
  }
  async unlock(origin: string, credential: string) {
    if (this.opening) throw new Error('Vaultflare is already unlocking.');
    this.lock('');
    this.opening = true;
    this.touch();
    const scope = this.guard();
    try {
      await withVault(
        origin,
        async (connection) => {
          const session = await connection.bootstrap();
          const metadata = await connection.metadata(session);
          if (!metadata) throw new Error('Set up your vault in the Vaultflare web app first.');
          scope.check();
          const host = await openCrypto(() => {
            if (scope.epoch === this.epoch)
              this.lock('Lost the cryptographic host. Unlock Vaultflare again.');
          }, scope.signal);
          try {
            scope.check();
          } catch (error) {
            host.close();
            throw error;
          }
          this.host = host;
          const deriving = host.call({
            op: 'unlock',
            bundle: metadata.bundle,
            vaultId: metadata.id,
            credential,
            recovery: false,
          });
          credential = '';
          await deriving;
          scope.check();
          const loaded = await connection.snapshot(session, metadata.id);
          if (!sameWrapping(metadata, loaded.metadata)) throw new VaultChangedError();
          await this.refresh(loaded, host, scope);
          this.binding = { origin, session, metadata: loaded.metadata };
        },
        scope.signal,
      );
      scope.check();
      this.reason = '';
      this.changed();
    } catch (error) {
      if (scope.epoch === this.epoch) this.lock(this.authMessage(error) ?? '');
      throw new Error(
        this.authMessage(error) ??
          (error instanceof Error ? error.message : 'Vault unlock failed.'),
        { cause: error },
      );
    } finally {
      credential = '';
      this.opening = false;
    }
  }
  labels(scope: Scope, origin: string | null, search = ''): Label[] {
    scope.check();
    const term = search.trim().toLowerCase();
    return this.index.filter((label) =>
      term
        ? `${label.name}\n${label.username}\n${label.origin ?? ''}`.toLowerCase().includes(term)
        : !!origin && label.origin === origin,
    );
  }
  row(scope: Scope, id: string, version: number) {
    scope.check();
    const row = this.rows.get(id);
    return row?.data && row.version === version ? row : undefined;
  }
  async use<T>(scope: Scope, act: (access: VaultAccess) => Promise<T>): Promise<T> {
    scope.check();
    const binding = this.binding!;
    const host = this.host!;
    try {
      return await withVault(
        binding.origin,
        async (connection) => {
          const session = await connection.bootstrap();
          if (session.identity !== binding.session.identity) throw new VaultChangedError();
          const current = await connection.metadata(session);
          if (!current || !sameWrapping(current, binding.metadata)) throw new VaultChangedError();
          scope.check();
          const result = await act({ scope, binding, host, connection });
          scope.check();
          return result;
        },
        scope.signal,
      );
    } catch (error) {
      const auth = this.authMessage(error);
      if (auth && scope.epoch === this.epoch) this.lock(auth);
      if (auth) throw new Error(auth, { cause: error });
      throw error;
    }
  }
  private authMessage(error: unknown) {
    if (error instanceof ApiError && error.status === 401) return 'Sign in to Vaultflare.';
    if (error instanceof VaultChangedError || (error instanceof ApiError && error.status === 403))
      return 'Your authenticated vault or credentials changed. Unlock Vaultflare again.';
    return null;
  }
  async fresh({ connection, binding, scope }: VaultAccess) {
    const loaded = await connection.snapshot(binding.session, binding.metadata.id);
    if (!sameWrapping(binding.metadata, loaded.metadata)) throw new VaultChangedError();
    scope.check();
    return loaded;
  }
  async refresh(loaded: Snapshot, host: LocalCrypto, scope: Scope) {
    const index = await host.call<Label[]>({ op: 'index', snapshot: loaded });
    scope.check();
    this.rows = new Map(loaded.items.map((entry) => [entry.id, entry]));
    this.index = index;
  }
  async sync(scope: Scope) {
    await this.use(scope, async (access) =>
      this.refresh(await this.fresh(access), access.host, scope),
    );
  }
  async decrypt(
    row: EncryptedRecord,
    loaded: Metadata,
    { host, scope }: VaultAccess,
  ): Promise<Entry> {
    const [result] = await host.call<{ entry: Entry }[]>({
      op: 'decrypt',
      snapshot: { metadata: loaded, items: [row] },
    });
    scope.check();
    if (!result) throw new Error('The selected login no longer exists. Sync and review.');
    return result.entry;
  }
}
