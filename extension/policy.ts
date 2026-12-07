import { browser, hostGrant } from './browser';
import { hostnamePattern, vaultOrigin } from './origin';
import { object } from './port';

export type Flags = { inline: boolean; save: boolean };
export const OFF: Flags = { inline: false, save: false };
export const enabled = (flags: Flags) => flags.inline || flags.save;
export function retainedHost(
  host: string,
  vault: string | null,
  sites: Record<string, Flags>,
): boolean {
  return (
    (vault !== null && hostnamePattern(vault) === host) ||
    Object.entries(sites).some(([site, flags]) => enabled(flags) && hostnamePattern(site) === host)
  );
}
export async function getOrigin() {
  const { origin } = await browser.storage.local.get('origin');
  return typeof origin === 'string' ? vaultOrigin(origin) : null;
}
async function readSites() {
  const { sitePolicy } = await browser.storage.local.get('sitePolicy');
  const sites: Record<string, Flags> = {};
  for (const [origin, value] of Object.entries(object(sitePolicy) ?? {})) {
    const flags = object(value);
    if (vaultOrigin(origin) === origin && (flags?.inline === true || flags?.save === true))
      sites[origin] = { inline: flags.inline === true, save: flags.save === true };
  }
  return sites;
}
export class Policy {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly changed: () => void) {}
  async flags(site: string | null): Promise<Flags> {
    if (!site || site === (await getOrigin())) return OFF;
    const flags = (await readSites())[site];
    return flags && (await browser.permissions.contains(hostGrant(hostnamePattern(site))))
      ? flags
      : OFF;
  }
  private enqueue<T>(action: () => Promise<T>) {
    const next = this.queue.then(action);
    this.queue = next.catch(() => {});
    return next;
  }
  setOrigin(next: string, lock: () => void) {
    return this.enqueue(async () => {
      const current = await getOrigin();
      if (!(await browser.permissions.contains(hostGrant(hostnamePattern(next)))))
        throw new Error('Confirm the exact vault origin first.');
      if (current !== next) {
        lock();
        await browser.storage.local.set({ origin: next });
        const sites = await readSites();
        await this.register(next, sites);
        if (current) {
          const host = hostnamePattern(current);
          if (!retainedHost(host, next, sites)) await browser.permissions.remove(hostGrant(host));
        }
      }
      this.changed();
    });
  }
  setFlag(site: string, key: keyof Flags, on: boolean, stillSelected: () => Promise<void>) {
    return this.enqueue(async () => {
      const vault = await getOrigin();
      const host = hostnamePattern(site);
      const sites = await readSites();
      try {
        await stillSelected();
        if (site === vault || (on && !(await browser.permissions.contains(hostGrant(host)))))
          throw new Error('Site permission was not granted.');
        await stillSelected();
        const next = { ...(sites[site] ?? OFF), [key]: on };
        if (enabled(next)) sites[site] = next;
        else delete sites[site];
        await browser.storage.local.set({ sitePolicy: sites });
        this.changed();
        await this.register(vault, sites);
      } finally {
        if (!retainedHost(host, vault, await readSites()))
          await browser.permissions.remove(hostGrant(host));
      }
    });
  }
  reconcile(revoked: boolean) {
    return this.enqueue(async () => {
      const vault = await getOrigin();
      const sites = await readSites();
      let removed = false;
      if (revoked) {
        for (const site of Object.keys(sites)) {
          if (!(await browser.permissions.contains(hostGrant(hostnamePattern(site))))) {
            delete sites[site];
            removed = true;
          }
        }
      }
      if (removed) await browser.storage.local.set({ sitePolicy: sites });
      await this.register(vault, sites);
    });
  }
  private async register(vault: string | null, sites: Record<string, Flags>) {
    const hosts = new Set(
      Object.keys(sites)
        .filter((site) => site !== vault)
        .map(hostnamePattern),
    );
    const wanted = new Map<string, string>();
    for (const host of hosts) {
      if (await browser.permissions.contains(hostGrant(host)))
        wanted.set(
          'vf-' + btoa(host).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
          host,
        );
    }
    const registered = await browser.scripting.getRegisteredContentScripts();
    const expired = registered
      .filter((script) => !wanted.has(script.id))
      .map((script) => script.id);
    if (expired.length) await browser.scripting.unregisterContentScripts({ ids: expired });
    for (const script of registered) wanted.delete(script.id);
    if (wanted.size)
      await browser.scripting.registerContentScripts(
        [...wanted].map(([id, host]) => ({
          id,
          matches: [host],
          js: ['site.js'],
          allFrames: false,
          runAt: 'document_idle',
          persistAcrossSessions: false,
        })),
      );
  }
}
