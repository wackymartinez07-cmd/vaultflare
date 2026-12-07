import { argon2id } from 'hash-wasm';
import { z } from 'zod';
import {
  PROTOCOL,
  MAX_ITEMS,
  bundleSchema,
  entrySchema,
  envelopeSchema,
  idSchema,
  snapshotSchema,
  type Bundle,
  type Entry,
  type Envelope,
  type Snapshot,
} from '../shared/protocol';

export class KdfUnavailableError extends Error {}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const aad = (...context: unknown[]) =>
  encoder.encode(JSON.stringify(['VaultFlare', PROTOCOL, ...context]));
const bytes = (value: Uint8Array) => new Uint8Array(value).buffer;
export function encode(value: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < value.length; offset += 8192)
    binary += String.fromCharCode(...value.subarray(offset, offset + 8192));
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
export function decode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid encoding');
  const result = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
    c.charCodeAt(0),
  );
  if (encode(result) !== value) throw new Error('Noncanonical encoding');
  return result;
}
const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));
const aesKey = (raw: Uint8Array) =>
  crypto.subtle.importKey('raw', bytes(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);

async function seal(key: CryptoKey, plaintext: Uint8Array, context: Uint8Array): Promise<Envelope> {
  const nonce = random(12);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: bytes(nonce),
        additionalData: bytes(context),
        tagLength: 128,
      },
      key,
      bytes(plaintext),
    ),
  );
  return { algorithm: 'AES-256-GCM', nonce: encode(nonce), ciphertext: encode(ciphertext) };
}
async function open(
  key: CryptoKey,
  input: Envelope,
  context: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const envelope = envelopeSchema.parse(input);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: bytes(decode(envelope.nonce)),
        additionalData: bytes(context),
        tagLength: 128,
      },
      key,
      bytes(decode(envelope.ciphertext)),
    ),
  );
}
async function passwordKey(password: string, kdf: Bundle['master']['kdf']): Promise<CryptoKey> {
  bundleSchema.shape.master.shape.kdf.parse(kdf);
  if (encoder.encode(password).length > 1024) throw new Error('Master password is too long');
  const passwordBytes = encoder.encode(password); // Exact UTF-8; no implicit normalization.
  let raw: Uint8Array | undefined;
  try {
    try {
      raw = await argon2id({
        password: passwordBytes,
        salt: decode(kdf.salt),
        parallelism: kdf.parallelism,
        iterations: kdf.iterations,
        memorySize: kdf.memoryKiB,
        hashLength: 32,
        outputType: 'binary',
      });
    } catch {
      throw new KdfUnavailableError(
        'Unable to run Argon2id. Check WebAssembly support, browser security policy, and available memory, then reload and try again.',
      );
    }
    return await aesKey(raw);
  } finally {
    passwordBytes.fill(0);
    raw?.fill(0);
  }
}
async function recoveryKey(secret: string, vaultId: string): Promise<CryptoKey> {
  const raw = decode(secret);
  if (raw.length !== 32) throw new Error('Invalid recovery key');
  try {
    const key = await crypto.subtle.importKey('raw', bytes(raw), 'HKDF', false, ['deriveKey']);
    return await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: encoder.encode(vaultId),
        info: aad('recovery-KEK'),
      },
      key,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  } finally {
    raw.fill(0);
  }
}
async function wrapMaster(
  raw: Uint8Array,
  password: string,
  vaultId: string,
): Promise<Bundle['master']> {
  if (password.length < 14) throw new Error('Use at least 14 characters for your master password');
  const kdf: Bundle['master']['kdf'] = {
    algorithm: 'Argon2id',
    version: 19,
    memoryKiB: 65536,
    iterations: 3,
    parallelism: 4,
    salt: encode(random(16)),
  };
  return {
    kdf,
    data: await seal(await passwordKey(password, kdf), raw, aad('master-wrapper', vaultId, kdf)),
  };
}
export async function initialize(password: string, vaultId: string) {
  idSchema.parse(vaultId);
  const raw = random(32);
  const recoverySecret = encode(random(32));
  try {
    const master = await wrapMaster(raw, password, vaultId);
    const recovery = {
      algorithm: 'HKDF-SHA-256' as const,
      data: await seal(
        await recoveryKey(recoverySecret, vaultId),
        raw,
        aad('recovery-wrapper', vaultId),
      ),
    };
    const bundle: Bundle = { protocol: PROTOCOL, master, recovery };
    return { key: await aesKey(raw), bundle, recoverySecret };
  } finally {
    raw.fill(0);
  }
}
async function unwrap(bundle: Bundle, vaultId: string, credential: string, recovery: boolean) {
  const valid = bundleSchema.parse(bundle);
  idSchema.parse(vaultId);
  const raw = recovery
    ? await open(
        await recoveryKey(credential, vaultId),
        valid.recovery.data,
        aad('recovery-wrapper', vaultId),
      )
    : await open(
        await passwordKey(credential, valid.master.kdf),
        valid.master.data,
        aad('master-wrapper', vaultId, valid.master.kdf),
      );
  if (raw.length !== 32) {
    raw.fill(0);
    throw new Error('Invalid vault key');
  }
  return raw;
}
export async function unlock(
  bundle: Bundle,
  vaultId: string,
  credential: string,
  recovery = false,
): Promise<CryptoKey> {
  const raw = await unwrap(bundle, vaultId, credential, recovery);
  try {
    return await aesKey(raw);
  } finally {
    raw.fill(0);
  }
}
export async function rotateMaster(
  bundle: Bundle,
  vaultId: string,
  credential: string,
  newPassword: string,
  recovery = false,
): Promise<Bundle> {
  const raw = await unwrap(bundle, vaultId, credential, recovery);
  try {
    const master = await wrapMaster(raw, newPassword, vaultId);
    // Verify the new wrapper before proposing a persistent update.
    const check = await unwrap({ ...bundle, master }, vaultId, newPassword, false);
    check.fill(0);
    return { ...bundle, master };
  } finally {
    raw.fill(0);
  }
}
export async function rotateRecovery(
  bundle: Bundle,
  vaultId: string,
  credential: string,
  recovery = false,
) {
  const raw = await unwrap(bundle, vaultId, credential, recovery);
  const recoverySecret = encode(random(32));
  try {
    const data = await seal(
      await recoveryKey(recoverySecret, vaultId),
      raw,
      aad('recovery-wrapper', vaultId),
    );
    return {
      bundle: { ...bundle, recovery: { algorithm: 'HKDF-SHA-256' as const, data } },
      recoverySecret,
    };
  } finally {
    raw.fill(0);
  }
}
export async function encryptEntry(
  key: CryptoKey,
  vaultId: string,
  id: string,
  version: number,
  entry: Entry,
) {
  idSchema.parse(vaultId);
  idSchema.parse(id);
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('Invalid record version');
  const plaintext = encoder.encode(JSON.stringify(entrySchema.parse(entry)));
  try {
    return envelopeSchema.parse(await seal(key, plaintext, aad('item', vaultId, id, version)));
  } finally {
    plaintext.fill(0);
  }
}
export async function decryptEntry(
  key: CryptoKey,
  vaultId: string,
  id: string,
  version: number,
  data: Envelope,
): Promise<Entry> {
  const raw = await open(key, data, aad('item', vaultId, id, version));
  try {
    return entrySchema.parse(JSON.parse(decoder.decode(raw)));
  } finally {
    raw.fill(0);
  }
}
const backupSchema = z
  .object({
    format: z.literal('vaultflare-backup'),
    version: z.literal(PROTOCOL),
    vaultId: idSchema,
    bundle: bundleSchema,
    data: z
      .object({
        algorithm: z.literal('AES-256-GCM'),
        nonce: z.string().length(16),
        ciphertext: z.string().max(32_000_000),
      })
      .strict(),
  })
  .strict();
export async function exportBackup(key: CryptoKey, snapshot: Snapshot): Promise<string> {
  snapshotSchema.parse(snapshot);
  const { id, bundle } = snapshot.metadata;
  const plaintext = encoder.encode(JSON.stringify(snapshot));
  try {
    const data = await seal(key, plaintext, aad('backup', id, bundle));
    return JSON.stringify({
      format: 'vaultflare-backup',
      version: PROTOCOL,
      vaultId: id,
      bundle,
      data,
    });
  } finally {
    plaintext.fill(0);
  }
}
export async function importBackup(
  text: string,
  credential: string,
  recovery = false,
): Promise<Entry[]> {
  if (encoder.encode(text).length > 32_000_000) throw new Error('Backup is too large');
  const backup = backupSchema.parse(JSON.parse(text));
  const key = await unlock(backup.bundle, backup.vaultId, credential, recovery);
  // Backup payloads deliberately have a larger envelope bound than individual items.
  const raw = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: bytes(decode(backup.data.nonce)),
        additionalData: bytes(aad('backup', backup.vaultId, backup.bundle)),
        tagLength: 128,
      },
      key,
      bytes(decode(backup.data.ciphertext)),
    ),
  );
  try {
    const snapshot = snapshotSchema.parse(JSON.parse(decoder.decode(raw)));
    if (
      snapshot.metadata.id !== backup.vaultId ||
      JSON.stringify(snapshot.metadata.bundle) !== JSON.stringify(backup.bundle)
    )
      throw new Error('Backup context mismatch');
    const ids = new Set(snapshot.items.map((item) => item.id));
    if (ids.size !== snapshot.items.length || ids.size > MAX_ITEMS)
      throw new Error('Invalid backup manifest');
    // Authenticate every entry before returning anything that could be imported.
    return await Promise.all(
      snapshot.items
        .filter((item) => item.data)
        .map((item) => decryptEntry(key, backup.vaultId, item.id, item.version, item.data!)),
    );
  } finally {
    raw.fill(0);
  }
}
