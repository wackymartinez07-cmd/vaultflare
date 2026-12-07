import type { Entry, Snapshot } from '../shared/protocol';
import type { CryptoRequest } from '../src/crypto.worker';

export type Label = Pick<Entry, 'name' | 'username'> & {
  id: string;
  version: number;
  origin: string | null;
};
export type CryptoOp =
  | Extract<CryptoRequest, { op: 'unlock' | 'decrypt' | 'encrypt' }>
  | { op: 'index'; snapshot: Snapshot };
export type LocalCrypto = { call<T>(request: CryptoOp): Promise<T>; close(): void };
export type CryptoGlobal = typeof globalThis & {
  vaultflareCrypto?: (failure: () => void) => LocalCrypto;
};
