import type { Metadata } from './protocol';

export const IDLE_MS = 5 * 60 * 1000;
// Schemas fix the set of keys, but object property order can differ after parsing.
export function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]))
  );
}
export const sameWrapping = (left: Metadata, right: Metadata): boolean =>
  left.id === right.id &&
  left.wrappingVersion === right.wrappingVersion &&
  sameValue(left.bundle, right.bundle);
