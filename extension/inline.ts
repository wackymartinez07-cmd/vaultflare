import { idSchema } from '../shared/protocol';
import { browser, type Port } from './browser';
import type { Label } from './crypto-contract';
import { foreground } from './foreground';
import type { Flags, Policy } from './policy';
import { object, Peer } from './port';
import type { FormChoice, SiteDocument, Sites } from './sites';
import type { Scope, Vault } from './vault';

export type DraftImport = { origin: string; username: string; password: string };
export type ApprovalView = { origin: string; kind: keyof Flags; login?: Label };
type Invite = {
  challenge: string;
  document: SiteDocument;
  form: FormChoice;
  scope: Scope;
  kind: keyof Flags;
  expires: number;
};
type Pending = {
  invite: Invite;
  login?: Label;
  window: Promise<{ id?: number }>;
  invalid: boolean;
  claimed?: boolean;
};
export class Inline {
  private readonly invites = new Map<number, Invite>();
  private pending?: Pending;
  constructor(
    private readonly vault: Vault,
    private readonly sites: Sites,
    private readonly policy: Policy,
  ) {
    browser.tabs.onActivated.addListener(({ tabId, windowId }) => {
      const pending = this.pending;
      if (
        pending &&
        pending.invite.document.tab.windowId === windowId &&
        pending.invite.document.tab.id !== tabId
      )
        pending.invalid = true;
    });
  }
  close(document: SiteDocument) {
    const id = document.tab.id;
    if (this.invites.get(id)?.document === document) this.invites.delete(id);
    if (this.pending?.invite.document === document) this.pending.invalid = true;
  }
  leave(windowId: number) {
    const pending = this.pending;
    if (pending)
      void pending.window
        .then((window) => {
          if (this.pending === pending && window.id === windowId) {
            pending.invalid = true;
            this.pending = undefined;
          }
        })
        .catch(() => {});
  }
  async site(document: SiteDocument, value: unknown) {
    const command = object(value);
    const kind = command?.kind;
    const form = object(command?.form);
    if (
      command?.op !== 'offer' ||
      (kind !== 'inline' && kind !== 'save') ||
      !form ||
      !idSchema.safeParse(form.token).success ||
      typeof form.username !== 'boolean' ||
      typeof form.password !== 'boolean' ||
      (kind === 'save' && !form.password)
    )
      throw new Error('Unsupported sign-in action.');
    if (this.pending && !this.pending.invalid && this.pending.invite.expires > Date.now())
      return null;
    const scope = this.vault.scope();
    await this.sites.check(document, scope);
    if (!(await this.policy.flags(document.tab.origin))[kind]) return null;
    scope.check();
    if (kind === 'inline' && !this.vault.labels(scope, document.tab.origin).length) return null;
    const challenge = crypto.randomUUID();
    this.invites.set(document.tab.id, {
      challenge,
      document,
      form: { token: form.token as string, username: form.username, password: form.password },
      scope,
      kind,
      expires: Date.now() + 40_000,
    });
    return challenge;
  }
  connect(port: Port) {
    const sender = port.sender;
    const id = sender?.tab?.id;
    if (
      sender?.id !== browser.runtime.id ||
      sender.url !== browser.runtime.getURL('menu.html') ||
      sender.tab?.incognito ||
      id === undefined ||
      !sender.frameId ||
      sender.frameId < 1
    ) {
      port.disconnect();
      return;
    }
    let authorized: Invite | undefined;
    new Peer(port, async (value) => {
      const msg = object(value);
      if (msg?.op === 'claim' && !authorized) {
        const invite = this.invites.get(id);
        if (!invite || msg.challenge !== invite.challenge || invite.expires <= Date.now())
          throw new Error('No active Vaultflare request.');
        this.invites.delete(id);
        await this.sites.check(invite.document, invite.scope);
        if (!(await this.policy.flags(invite.document.tab.origin))[invite.kind])
          throw new Error('Site permission changed.');
        invite.scope.check();
        authorized = invite;
        return {
          kind: invite.kind,
          labels:
            invite.kind === 'inline'
              ? this.vault.labels(invite.scope, invite.document.tab.origin)
              : [],
        };
      }
      const invite = authorized;
      if (!invite || invite.expires <= Date.now()) throw new Error('No active Vaultflare request.');
      if (msg?.op === 'dismiss') {
        authorized = undefined;
        await invite.document.peer.call({ op: 'dismiss', restore: true }, 1000);
        return;
      }
      if (msg?.op !== 'review') throw new Error('Unknown Vaultflare menu command.');
      authorized = undefined;
      await this.sites.check(invite.document, invite.scope);
      if (!(await this.policy.flags(invite.document.tab.origin))[invite.kind])
        throw new Error('Site permission changed.');
      const login =
        invite.kind === 'inline'
          ? this.vault
              .labels(invite.scope, invite.document.tab.origin)
              .find((label) => label.id === msg.id && label.version === msg.version)
          : undefined;
      if (invite.kind === 'inline' && !login) throw new Error('The selected login changed.');
      if (this.pending && !this.pending.invalid && this.pending.invite.expires > Date.now())
        throw new Error('Finish the open Vaultflare review first.');
      await invite.document.peer.call({ op: 'dismiss' }, 1000);
      await this.sites.check(invite.document, invite.scope);
      invite.scope.check();
      if (!invite.document.peer.alive) throw new Error('The sign-in document changed.');
      const window = browser.windows.create({
        url: browser.runtime.getURL('approval.html'),
        type: 'popup',
        focused: true,
        width: 430,
        height: 510,
      });
      const pending = { invite, login, window, invalid: false };
      this.pending = pending;
      try {
        await window;
      } catch (error) {
        if (this.pending === pending) this.pending = undefined;
        throw error;
      }
    });
  }
  async approve(
    windowId: number,
    value: unknown,
  ): Promise<ApprovalView | DraftImport | string | null> {
    const pending = this.pending;
    const msg = object(value);
    if (!pending || (await pending.window).id !== windowId || this.pending !== pending)
      throw new Error('No active Vaultflare review.');
    if (msg?.op === 'cancel') {
      this.pending = undefined;
      return null;
    }
    const { document, form, kind, scope } = pending.invite;
    if (pending.invalid || pending.invite.expires <= Date.now())
      throw new Error(
        'The selected sign-in page changed. Open the Vaultflare toolbar to enter the login manually.',
      );
    scope.check();
    if (msg?.op === 'review') return { origin: document.tab.origin, kind, login: pending.login };
    if (msg?.op !== 'confirm' || pending.claimed)
      throw new Error('Unknown or completed Vaultflare review command.');
    pending.claimed = true;
    try {
      const from = await browser.windows.get(windowId);
      const tab = await browser.tabs.get(document.tab.id);
      if (
        !from.focused ||
        !tab.active ||
        tab.incognito ||
        tab.url !== document.tab.href ||
        !document.peer.alive ||
        !(await this.policy.flags(document.tab.origin))[kind]
      )
        throw new Error(
          'The sign-in page changed. Open the Vaultflare toolbar to enter the login manually.',
        );
      scope.check();
      if (pending.invalid) throw new Error('The sign-in page changed.');
      await browser.windows.update(document.tab.windowId, { focused: true });
      const active = await foreground();
      if (active?.id !== document.tab.id || active.href !== document.tab.href)
        throw new Error('The sign-in page is no longer active.');
      const approved = this.vault.scope(true);
      if (approved.epoch !== scope.epoch) throw new Error('Vault locked.');
      const guarded: Scope = {
        ...approved,
        check: () => {
          approved.check();
          if (pending.invalid || pending.invite.expires <= Date.now())
            throw new Error('The selected sign-in page changed.');
        },
      };
      if (pending.login) {
        await this.sites.fill({
          document,
          form,
          id: pending.login.id,
          version: pending.login.version,
          scope: guarded,
          inline: true,
        });
        return 'Login filled. Vaultflare did not submit the form.';
      }
      if (!(await this.policy.flags(document.tab.origin)).save)
        throw new Error('Save review is disabled for this site.');
      await this.sites.check(document, guarded);
      const imported = object(await document.peer.call({ op: 'import', token: form.token }, 3000));
      await this.sites.check(document, guarded);
      if (typeof imported?.password !== 'string' || typeof imported.username !== 'string')
        throw new Error('The form could not be imported.');
      if ((await browser.windows.get(document.tab.windowId)).focused)
        await browser.windows.update(windowId, { focused: true });
      guarded.check();
      return {
        origin: document.tab.origin,
        username: imported.username,
        password: imported.password,
      };
    } finally {
      if (this.pending === pending) this.pending = undefined;
    }
  }
}
