import { MAX_ITEMS, type Envelope, type Snapshot } from './protocol';
import { sameValue } from './vault-binding';

export type ItemWrite = {
  id: string;
  expectedVersion: number;
  expectedWrappingVersion: number;
  data: Envelope | null;
  committed: boolean;
  rejected?: boolean;
};
export function itemDecision(snapshot: Snapshot, attempt: ItemWrite, pending: boolean) {
  const record = snapshot.items.find((item) => item.id === attempt.id);
  if (record?.version === attempt.expectedVersion + 1 && sameValue(record.data, attempt.data))
    return 'confirmed';
  const unchanged = record
    ? record.version === attempt.expectedVersion
    : attempt.expectedVersion === 0;
  if (!attempt.committed && unchanged) {
    if (snapshot.metadata.wrappingVersion > attempt.expectedWrappingVersion) return 'wrapping';
    if (attempt.expectedVersion === 0 && !record && snapshot.items.length >= MAX_ITEMS)
      return 'capacity';
  }
  if (pending) return 'pending';
  if (!attempt.committed && !attempt.rejected && !unchanged) return 'superseded';
  if (attempt.committed || attempt.rejected || !unchanged) return 'review';
  return 'retry';
}
