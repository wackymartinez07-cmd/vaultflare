import { z } from 'zod';
import { itemDecision, type ItemWrite } from '../shared/item-reconciliation';
import {
  MAX_ITEMS,
  entrySchema,
  idSchema,
  revisionSchema,
  type Entry,
  type Envelope,
  type Snapshot,
} from '../shared/protocol';
import { ApiError, VaultChangedError, writeOutcomeUnknown } from '../src/api';
import { matchOrigin, vaultOrigin } from './origin';
import type { Scope, Vault, VaultAccess } from './vault';

export type EditTarget = { id: string; version: number };
export type DraftValues = {
  origin: string;
  name: string;
  username: string;
  password?: string;
  target?: EditTarget;
};
export type WriteState = { uncertain: boolean; retryable: boolean };
const draftSchema = z
  .object({
    origin: z
      .string()
      .max(2000)
      .refine((value) => vaultOrigin(value) === value),
    name: z.string().trim().min(1).max(200),
    username: z.string().max(500),
    password: z.string().max(2000).optional(),
    target: z
      .object({ id: idSchema, version: revisionSchema.min(1) })
      .strict()
      .optional(),
  })
  .strict();
type EncryptedAttempt = ItemWrite & {
  identity: string;
  vaultId: string;
  uncertain: boolean;
  retryable: boolean;
};
const unknown =
  'The save could not be confirmed. Sync to check the encrypted write before trying again.';
const conflict = 'The login changed in Vaultflare. Review the latest login before saving again.';

export class Writes {
  private attempt?: EncryptedAttempt;
  private active?: symbol;
  constructor(private readonly vault: Vault) {}
  clear() {
    this.attempt = undefined;
    this.active = undefined;
  }
  view(): WriteState {
    return { uncertain: !!this.attempt, retryable: this.attempt?.retryable === true };
  }
  async save(scope: Scope, value: unknown, approvedOrigin?: string) {
    const parsed = draftSchema.safeParse(value);
    if (!parsed.success)
      throw new Error(
        'Enter a valid login name and exact HTTPS origin, and check the field lengths.',
      );
    const draft: DraftValues = parsed.data;
    if (approvedOrigin && draft.origin !== approvedOrigin)
      throw new Error('The draft does not match the reviewed origin.');
    return this.run(scope, async () => {
      if (this.attempt) throw new Error(unknown);
      try {
        return await this.vault.use(scope, async (access) => {
          const loaded = await this.vault.fresh(access);
          const at = new Date().toISOString();
          let entry: Entry;
          const id = draft.target?.id ?? crypto.randomUUID();
          const version = draft.target?.version ?? 0;
          if (draft.target) {
            const row = loaded.items.find((item) => item.id === id);
            if (!row?.data || row.version !== version) {
              await this.vault.refresh(loaded, access.host, scope);
              throw new Error(conflict);
            }
            const previous = await this.vault.decrypt(row, loaded.metadata, access);
            if (!matchOrigin(previous.url, draft.origin))
              throw new Error('The selected login does not match the proposed origin.');
            entry = {
              ...previous,
              name: draft.name,
              username: draft.username,
              password: draft.password ?? previous.password,
              updatedAt: at,
            };
          } else {
            if (loaded.items.length >= MAX_ITEMS)
              throw new Error('The vault has reached its lifetime item capacity.');
            entry = {
              name: draft.name,
              username: draft.username,
              password: draft.password ?? '',
              url: draft.origin,
              notes: '',
              folder: '',
              favorite: false,
              createdAt: at,
              updatedAt: at,
            };
          }
          const validated = entrySchema.safeParse(entry);
          if (!validated.success) throw new Error('The login exceeds the vault size limit.');
          const encrypting = access.host.call<Envelope>({
            op: 'encrypt',
            vaultId: loaded.metadata.id,
            id,
            version: version + 1,
            entry: validated.data,
          });
          entry.password = '';
          draft.password = undefined;
          const data = await encrypting;
          scope.check();
          const attempt = {
            id,
            expectedVersion: version,
            expectedWrappingVersion: loaded.metadata.wrappingVersion,
            identity: access.binding.session.identity,
            vaultId: loaded.metadata.id,
            data,
            committed: false,
            uncertain: false,
            retryable: false,
          };
          this.attempt = attempt;
          await this.send(access, attempt);
          return this.inspect(access, attempt);
        });
      } catch (error) {
        scope.check();
        if (this.attempt) return this.unconfirmed(this.attempt);
        throw error;
      } finally {
        draft.password = undefined;
      }
    });
  }
  async sync(scope: Scope, retry = false) {
    return this.run(scope, async () => {
      const attempt = this.attempt;
      if (!attempt) {
        if (retry) throw new Error('There is no encrypted write to retry.');
        await this.vault.sync(scope);
        return 'Vault synchronized.';
      }
      if (retry && !attempt.retryable)
        throw new Error('Sync and review the outcome before retrying.');
      attempt.retryable = false;
      try {
        return await this.vault.use(scope, async (access) => {
          const text = await this.inspect(access, attempt);
          if (!retry || this.attempt !== attempt || !attempt.retryable) return text;
          attempt.retryable = false;
          await this.send(access, attempt);
          return this.inspect(access, attempt);
        });
      } catch (error) {
        scope.check();
        if (this.attempt === attempt) return this.unconfirmed(attempt);
        throw error;
      }
    });
  }
  private async run<T>(scope: Scope, action: () => Promise<T>): Promise<T> {
    scope.check();
    if (this.active) throw new Error('A Vaultflare save or sync is already running.');
    const job = Symbol();
    this.active = job;
    try {
      return await action();
    } finally {
      if (this.active === job) this.active = undefined;
    }
  }
  private unconfirmed(attempt: EncryptedAttempt) {
    attempt.retryable = false;
    if (attempt.committed)
      return 'Saved. The server confirmed the write, but refresh failed. Sync before making another change.';
    if (attempt.rejected && !attempt.uncertain)
      return 'The write was rejected. Sync and review before saving again.';
    attempt.uncertain = true;
    return unknown;
  }
  private async send(access: VaultAccess, attempt: EncryptedAttempt) {
    this.requireBinding(access, attempt);
    try {
      await access.connection.putItem(access.binding.session, attempt.id, {
        vaultId: attempt.vaultId,
        expectedVersion: attempt.expectedVersion,
        expectedWrappingVersion: attempt.expectedWrappingVersion,
        data: attempt.data,
      });
      access.scope.check();
      attempt.committed = true;
    } catch (error) {
      access.scope.check();
      if (
        error instanceof VaultChangedError ||
        (error instanceof ApiError && [401, 403].includes(error.status))
      )
        throw error;
      if (writeOutcomeUnknown(error)) attempt.uncertain = true;
      else if (error instanceof ApiError && error.status === 409)
        attempt.rejected = !attempt.uncertain;
      else if (!attempt.uncertain) {
        this.attempt = undefined;
        throw error;
      } else throw error;
    }
  }
  private async inspect(access: VaultAccess, attempt: EncryptedAttempt) {
    this.requireBinding(access, attempt);
    const loaded = await this.vault.fresh(access);
    await this.vault.refresh(loaded, access.host, access.scope);
    return this.decide(loaded, attempt);
  }
  private decide(loaded: Snapshot, attempt: EncryptedAttempt) {
    switch (itemDecision(loaded, attempt, false)) {
      case 'confirmed':
        this.attempt = undefined;
        return 'Saved. The stored encrypted record was verified.';
      case 'retry':
        attempt.retryable = true;
        return 'The save is not confirmed. You can retry the exact same encrypted write.';
      case 'pending':
        return unknown;
      case 'capacity':
        this.attempt = undefined;
        return 'The login was not saved: the vault has reached its lifetime item capacity.';
      case 'wrapping':
        this.attempt = undefined;
        return 'The login was not saved: vault credentials changed.';
      case 'superseded':
        this.attempt = undefined;
        return 'The earlier save cannot be confirmed. The login changed; review the latest version.';
      case 'review':
        this.attempt = undefined;
        return attempt.committed
          ? 'Saved, but the login has since changed. Review the latest version.'
          : conflict;
    }
  }
  private requireBinding(access: VaultAccess, attempt: EncryptedAttempt) {
    access.scope.check();
    if (
      access.binding.session.identity !== attempt.identity ||
      access.binding.metadata.id !== attempt.vaultId
    )
      throw new VaultChangedError();
  }
}
