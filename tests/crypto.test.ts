import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as hashWasm from 'hash-wasm';
import { argon2id } from 'hash-wasm';
import {
  decode,
  decryptEntry,
  encode,
  encryptEntry,
  exportBackup,
  importBackup,
  initialize,
  rotateMaster,
  rotateRecovery,
  unlock,
} from '../src/crypto';
import type { Entry, Snapshot } from '../shared/protocol';

vi.mock('hash-wasm', { spy: true });

const password = 'an example master passphrase';
const vaultId = crypto.randomUUID();
const id = crypto.randomUUID();
const entry: Entry = {
  name: 'Example account',
  username: 'alice@example.test',
  password: 'secret-not-for-storage',
  url: 'https://example.test',
  notes: 'Private note 🗝',
  folder: 'Personal',
  favorite: true,
  createdAt: '2026-11-15T00:00:00.000Z',
  updatedAt: '2026-11-15T00:00:00.000Z',
};
let initialized: Awaited<ReturnType<typeof initialize>>;
let snapshot: Snapshot;
const corrupt = (value: string) => (value[0] === 'A' ? 'B' : 'A') + value.slice(1);

beforeAll(async () => {
  initialized = await initialize(password, vaultId);
  snapshot = {
    metadata: { id: vaultId, revision: 1, wrappingVersion: 1, bundle: initialized.bundle },
    items: [{ id, version: 1, data: await encryptEntry(initialized.key, vaultId, id, 1, entry) }],
  };
});

describe('cryptographic known answers', () => {
  it('matches the Argon2 reference implementation Argon2id v19 vector', async () => {
    // https://github.com/P-H-C/phc-winner-argon2/blob/master/src/test.c
    const hash = await argon2id({
      password: 'password',
      salt: 'somesalt',
      memorySize: 65536,
      iterations: 2,
      parallelism: 1,
      hashLength: 32,
      outputType: 'hex',
    });
    expect(hash).toBe('09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7');
  });
  it('reports a failed Argon2 engine without exposing its internal error', async () => {
    const derive = vi.mocked(hashWasm.argon2id);
    derive.mockClear();
    derive.mockRejectedValueOnce(new Error('engine detail'));
    try {
      const result = initialize(password, vaultId);
      await expect(result).rejects.toThrow('Unable to run Argon2id');
      await expect(result).rejects.not.toThrow('engine detail');
      expect(derive).toHaveBeenCalledOnce();
    } finally {
      derive.mockRestore();
    }
  });
  it('checks the Web Crypto AES-256-GCM primitive against the NIST empty-plaintext vector', async () => {
    const key = await crypto.subtle.importKey('raw', new Uint8Array(32), 'AES-GCM', false, [
      'encrypt',
    ]);
    const result = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: new Uint8Array(12), tagLength: 128 },
      key,
      new Uint8Array(),
    );
    expect(Buffer.from(result).toString('hex')).toBe('530f8afbc74536b9a963b4f1c4cb738b');
  });
});

describe('vault encryption and wrapping', () => {
  it('decrypts entries after password unlock with a non-extractable key', async () => {
    const key = await unlock(initialized.bundle, vaultId, password);
    expect(key.extractable).toBe(false);
    expect(await decryptEntry(key, vaultId, id, 1, snapshot.items[0].data!)).toEqual(entry);
    expect(JSON.stringify(snapshot)).not.toContain(entry.password);
  });
  it('rejects incorrect master password', async () => {
    await expect(
      unlock(initialized.bundle, vaultId, 'incorrect master passphrase'),
    ).rejects.toThrow();
  });
  it('rejects a modified wrapping and a substituted vault', async () => {
    const changed = structuredClone(initialized.bundle);
    changed.master.data.ciphertext = corrupt(changed.master.data.ciphertext);
    await expect(unlock(changed, vaultId, password)).rejects.toThrow();
    await expect(unlock(initialized.bundle, crypto.randomUUID(), password)).rejects.toThrow();
  });
  it('rejects unsupported or excessive KDF metadata before deriving', async () => {
    const changed = structuredClone(initialized.bundle);
    Object.assign(changed.master.kdf, { memoryKiB: 2147483647 });
    await expect(unlock(changed, vaultId, password)).rejects.toThrow();
  });
  it.each(['ciphertext', 'nonce'] as const)('rejects tampered %s', async (field) => {
    const data = { ...snapshot.items[0].data! };
    data[field] = corrupt(data[field]);
    await expect(decryptEntry(initialized.key, vaultId, id, 1, data)).rejects.toThrow();
  });
  it('authenticates item identity and record version', async () => {
    const data = snapshot.items[0].data!;
    await expect(
      decryptEntry(initialized.key, vaultId, crypto.randomUUID(), 1, data),
    ).rejects.toThrow();
    await expect(decryptEntry(initialized.key, vaultId, id, 2, data)).rejects.toThrow();
  });
  it('generates independent nonces for repeated encryption', async () => {
    const results = await Promise.all(
      Array.from({ length: 100 }, () => encryptEntry(initialized.key, vaultId, id, 1, entry)),
    );
    expect(new Set(results.map((result) => result.nonce)).size).toBe(100);
    expect(results.every((result) => decode(result.nonce).length === 12)).toBe(true);
  });
  it('rejects invalid entry URLs', async () => {
    await expect(
      encryptEntry(initialized.key, vaultId, id, 1, { ...entry, url: 'javascript:alert(1)' }),
    ).rejects.toThrow();
  });
  it('round-trips large buffers without spreading them onto the call stack', () => {
    const value = new Uint8Array(200000).fill(127);
    expect(decode(encode(value))).toEqual(value);
    expect(() => decode('ab=')).toThrow();
    expect(() => decode('AB')).toThrow(); // Noncanonical unused bits.
  });
});

describe('backup, rotation, and recovery', () => {
  it('restores an independently encrypted backup using password and recovery', async () => {
    const text = await exportBackup(initialized.key, snapshot);
    expect(text).not.toContain(entry.password);
    expect(await importBackup(text, password)).toEqual([entry]);
    expect(await importBackup(text, initialized.recoverySecret, true)).toEqual([entry]);
  });
  it('rejects modified backup data, context, and wrong credentials', async () => {
    const text = await exportBackup(initialized.key, snapshot);
    const changed = JSON.parse(text);
    changed.data.ciphertext = corrupt(changed.data.ciphertext);
    await expect(importBackup(JSON.stringify(changed), password)).rejects.toThrow();
    const renamed = JSON.parse(text);
    renamed.vaultId = crypto.randomUUID();
    await expect(importBackup(JSON.stringify(renamed), password)).rejects.toThrow();
    await expect(importBackup(text, 'wrong password')).rejects.toThrow();
  });
  it('rejects a truncated, oversized, or unsupported backup', async () => {
    await expect(importBackup('{', password)).rejects.toThrow();
    await expect(importBackup('x'.repeat(32_000_001), password)).rejects.toThrow();
    const changed = JSON.parse(await exportBackup(initialized.key, snapshot));
    changed.version = 2;
    await expect(importBackup(JSON.stringify(changed), password)).rejects.toThrow();
  });
  it('authenticates each item before returning import content', async () => {
    const changed = structuredClone(snapshot);
    changed.items[0].data!.ciphertext = corrupt(changed.items[0].data!.ciphertext);
    const text = await exportBackup(initialized.key, changed);
    await expect(importBackup(text, password)).rejects.toThrow();
  });
  it('rejects duplicate records in an authenticated manifest', async () => {
    const changed = structuredClone(snapshot);
    changed.items.push(changed.items[0]);
    await expect(
      importBackup(await exportBackup(initialized.key, changed), password),
    ).rejects.toThrow();
  });
  it('changes master password without re-encrypting entries', async () => {
    const nextPassword = 'my replacement master passphrase';
    const next = await rotateMaster(initialized.bundle, vaultId, password, nextPassword);
    expect(next.recovery).toEqual(initialized.bundle.recovery);
    expect(next.master.kdf.salt).not.toBe(initialized.bundle.master.kdf.salt);
    const key = await unlock(next, vaultId, nextPassword);
    expect(await decryptEntry(key, vaultId, id, 1, snapshot.items[0].data!)).toEqual(entry);
    await expect(unlock(next, vaultId, password)).rejects.toThrow();
    expect(await importBackup(await exportBackup(initialized.key, snapshot), password)).toEqual([
      entry,
    ]);
  });
  it('recovers and replaces the master password using the recovery key', async () => {
    const next = await rotateMaster(
      initialized.bundle,
      vaultId,
      initialized.recoverySecret,
      'recovered master passphrase',
      true,
    );
    const key = await unlock(next, vaultId, 'recovered master passphrase');
    expect(await decryptEntry(key, vaultId, id, 1, snapshot.items[0].data!)).toEqual(entry);
    await expect(unlock(next, vaultId, encode(new Uint8Array(32)), true)).rejects.toThrow();
  });
  it('replaces recovery credentials while preserving the master wrapping', async () => {
    const changed = await rotateRecovery(initialized.bundle, vaultId, password);
    expect(changed.bundle.master).toEqual(initialized.bundle.master);
    const key = await unlock(changed.bundle, vaultId, changed.recoverySecret, true);
    expect(await decryptEntry(key, vaultId, id, 1, snapshot.items[0].data!)).toEqual(entry);
    await expect(
      unlock(changed.bundle, vaultId, initialized.recoverySecret, true),
    ).rejects.toThrow();
  });
});
