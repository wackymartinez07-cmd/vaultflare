import { browser, type Tab } from './browser';
import { httpsOrigin } from './origin';

export type SiteTab = { id: number; windowId: number; origin: string; href: string };
export function siteTab(tab?: Tab): SiteTab | null {
  const origin = httpsOrigin(tab?.url);
  return origin && tab?.id !== undefined && tab.url && !tab.incognito && !tab.pendingUrl
    ? { id: tab.id, windowId: tab.windowId, origin, href: tab.url }
    : null;
}
export async function foreground(): Promise<SiteTab | null> {
  const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  return siteTab(tab);
}
