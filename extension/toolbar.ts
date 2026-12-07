import type { Label } from './crypto-contract';
import type { Flags } from './policy';
import type { VaultView } from './vault';
import type { WriteState } from './writes';

export type Toolbar = VaultView & {
  origin: string | null;
  configured: boolean;
  site: string | null;
  logins: Label[];
  flags: Flags;
  writes: WriteState;
};
