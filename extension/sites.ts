import { idSchema, revisionSchema } from '../shared/protocol';
import { browser, type Port } from './browser';
import { foreground, type SiteTab } from './foreground';
import { requireDocument, sameTab } from './guards';
import { httpsOrigin, matchOrigin } from './origin';
import { enabled, type Flags, type Policy } from './policy';
import { object, Peer } from './port';
import type { Scope, Vault } from './vault';

export type SiteDocument = { tab: SiteTab; peer: Peer; documentId?: string };
export type FormChoice = { token: string; username: boolean; password: boolean };
export type Picked = {
  document: SiteDocument;
  form: FormChoice;
  id: string;
  version: number;
  scope: Scope;
  inline?: true;
};

export class Sites {
  private readonly documents = new Map<number, SiteDocument>();
  private readonly opening = new Map<
    number,
    { tab: SiteTab; resolve: (document: SiteDocument) => void }
  >();
  private revision = 0;
  constructor(
    private readonly vault: Vault,
    private readonly policy: Policy,
    private readonly activity: (document: SiteDocument, value: unknown) => Promise<unknown>,
    private readonly disconnected: (document: SiteDocument) => void,
  ) {
    browser.tabs.onActivated.addListener(() => this.revision++);
    browser.windows.onFocusChanged.addListener(() => this.revision++);
    browser.permissions.onRemoved.addListener(() => this.revision++);
    browser.tabs.onUpdated.addListener((id, change) => {
      if (change.status === 'loading' || change.url !== undefined)
        this.documents.get(id)?.peer.close();
    });
    browser.tabs.onRemoved.addListener((id) => this.documents.get(id)?.peer.close());
  }
  clear() {
    for (const document of this.documents.values()) document.peer.close();
  }
  async connect(port: Port) {
    const source = port.sender;
    const id = source?.tab?.id;
    const href = source?.url;
    const origin = httpsOrigin(href);
    if (
      !source ||
      id === undefined ||
      !href ||
      !origin ||
      source.id !== browser.runtime.id ||
      !source.tab ||
      source.tab.incognito ||
      source.frameId !== 0 ||
      (source.documentLifecycle && source.documentLifecycle !== 'active')
    ) {
      port.disconnect();
      return;
    }
    const scope = this.vault.scope();
    const tab = { id, windowId: source.tab.windowId, href, origin };
    const flags = await this.policy.flags(origin);
    const expected = this.opening.get(id);
    scope.check();
    if (expected ? !sameTab(expected.tab, tab) : !enabled(flags)) {
      port.disconnect();
      return;
    }
    const peer = new Peer(
      port,
      (value) => this.activity(document, value),
      () => {
        if (this.documents.get(id)?.peer === peer) this.documents.delete(id);
        this.disconnected(document);
      },
    );
    const document: SiteDocument = { tab, peer, documentId: source.documentId };
    this.documents.get(id)?.peer.close();
    this.documents.set(id, document);
    expected?.resolve(document);
    if (enabled(flags))
      await peer.call({ op: 'watch', flags } satisfies { op: 'watch'; flags: Flags }, 2000);
  }
  async activate(tab: SiteTab | null) {
    if (tab && this.vault.view().unlocked && enabled(await this.policy.flags(tab.origin)))
      await this.inject(tab);
  }
  private async inject(tab: SiteTab): Promise<SiteDocument> {
    const found = this.documents.get(tab.id);
    if (found?.peer.alive && sameTab(found.tab, tab)) return found;
    if (this.opening.has(tab.id)) throw new Error('A site action is already starting. Try again.');
    const { promise, resolve, reject } = Promise.withResolvers<SiteDocument>();
    void promise.catch(() => {});
    this.opening.set(tab.id, { tab, resolve });
    const timer = setTimeout(
      () => reject(new Error('No supported sign-in document is available.')),
      3000,
    );
    try {
      const [result] = await browser.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        files: ['site.js'],
      });
      const document = await promise;
      if (
        !result ||
        result.frameId !== 0 ||
        (result.documentId && result.documentId !== document.documentId)
      ) {
        document.peer.close();
        throw new Error('The sign-in document changed.');
      }
      return document;
    } finally {
      clearTimeout(timer);
      this.opening.delete(tab.id);
    }
  }
  async check(document: SiteDocument, scope: Scope, revision = this.revision) {
    const current = await foreground();
    scope.check();
    requireDocument(
      current,
      document.tab,
      this.revision,
      revision,
      document.peer.alive && this.documents.get(document.tab.id) === document,
    );
  }
  async fromToolbar(vaultOrigin: string, viewed: SiteTab | null, id: unknown, version: unknown) {
    const scope = this.vault.scope(true);
    const revision = this.revision;
    const tab = await foreground();
    if (
      !tab ||
      !viewed ||
      !sameTab(tab, viewed) ||
      tab.origin === vaultOrigin ||
      !idSchema.safeParse(id).success ||
      !revisionSchema.safeParse(version).success
    )
      throw new Error(
        'Open the toolbar on the matching HTTPS sign-in site and choose the login again.',
      );
    if (
      !this.vault
        .labels(scope, tab.origin)
        .some((label) => label.id === id && label.version === version)
    )
      throw new Error('This login does not match the active site, or has changed.');
    const document = await this.inject(tab);
    await this.check(document, scope, revision);
    const form = await document.peer.call<FormChoice>({ op: 'prepare' }, 3000);
    await this.fill(
      { document, form, scope, id: id as string, version: version as number },
      revision,
    );
  }
  async fill({ document, form, id, version, scope, inline }: Picked, revision = this.revision) {
    await this.check(document, scope, revision);
    if (
      !this.vault.row(scope, id, version) ||
      !this.vault
        .labels(scope, document.tab.origin)
        .some((label) => label.id === id && label.version === version)
    )
      throw new Error('The selected login has changed. Sync and review.');
    await this.vault.use(scope, async (access) => {
      const loaded = await this.vault.fresh(access);
      const selected = loaded.items.find((row) => row.id === id);
      if (!selected?.data || selected.version !== version)
        throw new Error('The selected login changed in Vaultflare. Sync and review.');
      const entry = await this.vault.decrypt(selected, loaded.metadata, access);
      if (
        !matchOrigin(entry.url, document.tab.origin) ||
        httpsOrigin(document.tab.href) !== document.tab.origin
      )
        throw new Error('The login is not for this site.');
      if (inline && !(await this.policy.flags(document.tab.origin)).inline)
        throw new Error('Inline suggestions are disabled for this site.');
      await this.check(document, scope, revision);
      const values = {
        ...(form.username ? { username: entry.username } : {}),
        ...(form.password ? { password: entry.password } : {}),
      };
      const result = object(
        await document.peer.call({ op: 'fill', token: form.token, values }, 3000),
      );
      scope.check();
      if (result?.placed !== true)
        throw new Error('The sign-in fields changed. No fill was confirmed.');
    });
  }
}
