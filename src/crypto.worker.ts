/// <reference lib="webworker" />
import * as vault from './crypto';
import { bundleSchema, type Bundle, type Entry, type Snapshot } from '../shared/protocol';

type Request =
  | { op: 'initialize'; password: string; vaultId: string }
  | { op: 'unlock'; bundle: Bundle; vaultId: string; credential: string; recovery: boolean }
  | { op: 'decrypt'; snapshot: Snapshot }
  | { op: 'encrypt'; vaultId: string; id: string; version: number; entry: Entry }
  | { op: 'export'; snapshot: Snapshot }
  | { op: 'import'; text: string; credential: string; recovery: boolean }
  | {
      op: 'rotate';
      bundle: Bundle;
      vaultId: string;
      credential: string;
      password: string;
      recovery: boolean;
    }
  | { op: 'recover'; bundle: Bundle; vaultId: string; credential: string; recovery: boolean };

export type CryptoRequest = Request;
class WorkerRequestError extends Error {}
class WorkerFatalError extends Error {}

type UnlockedVault = { key: CryptoKey; vaultId: string; fingerprints: Set<string> };
const MAX_ACCEPTED_BUNDLES = 16;
let unlocked: UnlockedVault | undefined;
let failed = false;

function requireLocked() {
  if (unlocked) throw new WorkerRequestError('Vault is already unlocked. Close the client first.');
}

function requireVault(vaultId: string): UnlockedVault {
  if (!unlocked) throw new WorkerRequestError('Vault locked');
  if (vaultId !== unlocked.vaultId) {
    throw new WorkerRequestError('Vault ID does not match the unlocked vault.');
  }
  return unlocked;
}

async function fingerprintBundle(bundle: Bundle): Promise<string> {
  // Parsing strictly validates the bundle and reconstructs its fields in schema order.
  const encoded = new TextEncoder().encode(JSON.stringify(bundleSchema.parse(bundle)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoded));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function requireAcceptedBundle(state: UnlockedVault, bundle: Bundle) {
  let fingerprint: string;
  try {
    fingerprint = await fingerprintBundle(bundle);
  } catch {
    throw new WorkerFatalError();
  }
  if (!state.fingerprints.has(fingerprint)) throw new WorkerFatalError();
}

async function requireSnapshotKey(snapshot: Snapshot): Promise<CryptoKey> {
  const state = unlocked;
  if (!state) throw new WorkerRequestError('Vault locked');
  if (!snapshot?.metadata || snapshot.metadata.id !== state.vaultId) throw new WorkerFatalError();
  await requireAcceptedBundle(state, snapshot.metadata.bundle);
  return state.key;
}

async function verifyBundleKey(
  key: CryptoKey,
  bundle: Bundle,
  vaultId: string,
  credential: string,
  recovery: boolean,
) {
  const candidate = await vault.unlock(bundle, vaultId, credential, recovery);
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const algorithm = { name: 'AES-GCM', iv: crypto.getRandomValues(new Uint8Array(12)) };
  try {
    // CryptoKeys are non-extractable. Authenticate a random challenge to compare key material.
    const ciphertext = await crypto.subtle.encrypt(algorithm, key, challenge);
    let plaintext: Uint8Array;
    try {
      plaintext = new Uint8Array(await crypto.subtle.decrypt(algorithm, candidate, ciphertext));
    } catch {
      throw new WorkerRequestError('Bundle key does not match the unlocked vault.');
    }
    try {
      if (
        plaintext.length !== challenge.length ||
        !plaintext.every((byte, index) => byte === challenge[index])
      ) {
        throw new WorkerRequestError('Bundle key does not match the unlocked vault.');
      }
    } finally {
      plaintext.fill(0);
    }
  } finally {
    challenge.fill(0);
  }
}

async function handle(message: Request): Promise<unknown> {
  switch (message.op) {
    case 'initialize': {
      requireLocked();
      const result = await vault.initialize(message.password, message.vaultId);
      const fingerprint = await fingerprintBundle(result.bundle);
      if (failed) return;
      unlocked = {
        key: result.key,
        vaultId: message.vaultId,
        fingerprints: new Set([fingerprint]),
      };
      return { bundle: result.bundle, recoverySecret: result.recoverySecret };
    }
    case 'unlock': {
      requireLocked();
      const key = await vault.unlock(
        message.bundle,
        message.vaultId,
        message.credential,
        message.recovery,
      );
      const fingerprint = await fingerprintBundle(message.bundle);
      if (failed) return;
      unlocked = { key, vaultId: message.vaultId, fingerprints: new Set([fingerprint]) };
      return true;
    }
    case 'import':
      // Import authenticates a separate backup and does not replace the unlocked key.
      return vault.importBackup(message.text, message.credential, message.recovery);
    case 'rotate': {
      const state = requireVault(message.vaultId);
      const key = state.key;
      // Do not bless an unknown second wrapper merely because one credential works.
      await requireAcceptedBundle(state, message.bundle);
      // Candidates may never evict a still-live bundle; re-unlock when the bound is reached.
      if (state.fingerprints.size >= MAX_ACCEPTED_BUNDLES) throw new WorkerFatalError();
      await verifyBundleKey(
        key,
        message.bundle,
        message.vaultId,
        message.credential,
        message.recovery,
      );
      const bundle = await vault.rotateMaster(
        message.bundle,
        message.vaultId,
        message.credential,
        message.password,
        message.recovery,
      );
      await verifyBundleKey(key, bundle, message.vaultId, message.password, false);
      const fingerprint = await fingerprintBundle(bundle);
      if (failed) return;
      state.fingerprints.add(fingerprint);
      return bundle;
    }
    case 'recover': {
      const state = requireVault(message.vaultId);
      const key = state.key;
      await requireAcceptedBundle(state, message.bundle);
      if (state.fingerprints.size >= MAX_ACCEPTED_BUNDLES) throw new WorkerFatalError();
      await verifyBundleKey(
        key,
        message.bundle,
        message.vaultId,
        message.credential,
        message.recovery,
      );
      const result = await vault.rotateRecovery(
        message.bundle,
        message.vaultId,
        message.credential,
        message.recovery,
      );
      await verifyBundleKey(key, result.bundle, message.vaultId, result.recoverySecret, true);
      const fingerprint = await fingerprintBundle(result.bundle);
      if (failed) return;
      state.fingerprints.add(fingerprint);
      return result;
    }
    case 'decrypt': {
      const key = await requireSnapshotKey(message.snapshot);
      return Promise.all(
        message.snapshot.items
          .filter((item) => item.data)
          .map(async (item) => ({
            id: item.id,
            version: item.version,
            entry: await vault.decryptEntry(
              key,
              message.snapshot.metadata.id,
              item.id,
              item.version,
              item.data!,
            ),
          })),
      );
    }
    case 'encrypt': {
      const key = requireVault(message.vaultId).key;
      return vault.encryptEntry(key, message.vaultId, message.id, message.version, message.entry);
    }
    case 'export': {
      const key = await requireSnapshotKey(message.snapshot);
      return vault.exportBackup(key, message.snapshot);
    }
    default:
      throw new WorkerRequestError('Unsupported cryptographic operation.');
  }
}
// Serialize expensive crypto jobs to avoid parallel Argon2 memory spikes.
let pending = Promise.resolve();
function failFatal() {
  if (failed) return;
  failed = true;
  unlocked?.fingerprints.clear();
  unlocked = undefined;
  try {
    self.postMessage({ fatal: true });
  } catch {
    // The client watchdog also closes a worker that cannot send its fatal message.
  } finally {
    self.close();
  }
}
self.onmessageerror = failFatal;
self.onmessage = (event: MessageEvent<{ id: number; request: Request } | { type: 'ping' }>) => {
  if (!event.data || typeof event.data !== 'object') {
    failFatal();
    return;
  }
  if ('type' in event.data) {
    if (event.data.type !== 'ping') {
      failFatal();
      return;
    }
    if (!failed) {
      try {
        self.postMessage({ ready: true });
      } catch {
        failFatal();
      }
    }
    return;
  }
  const { id, request } = event.data;
  pending = pending
    .then(async () => {
      if (failed) return;
      try {
        const result = await handle(request);
        if (!failed) self.postMessage({ id, result });
      } catch (error) {
        if (failed) return;
        if (error instanceof WorkerFatalError) {
          failFatal();
          return;
        }
        self.postMessage({
          id,
          error:
            error instanceof WorkerRequestError || error instanceof vault.KdfUnavailableError
              ? error.message
              : 'Cryptographic operation failed. Check credentials and data integrity.',
        });
      }
    })
    .catch(failFatal);
};
