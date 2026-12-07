import type { SiteTab } from './foreground';

export function sameTab(a: SiteTab | null, b: SiteTab) {
  return a?.id === b.id && a.windowId === b.windowId && a.href === b.href && a.origin === b.origin;
}
export function requireEpoch(selected: number, current: number, signal: AbortSignal) {
  if (selected !== current || signal.aborted) throw new Error('Vault locked.');
}
export function requireDocument(
  current: SiteTab | null,
  selected: SiteTab,
  currentRevision: number,
  selectedRevision: number,
  bound: boolean,
) {
  if (!sameTab(current, selected) || currentRevision !== selectedRevision || !bound)
    throw new Error('The active tab or sign-in document changed. Choose the login again.');
}
