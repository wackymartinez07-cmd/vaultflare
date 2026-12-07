import { browser, hostGrant } from './browser';
import { connectTransport } from './connection';
import { connectCryptoHost } from './crypto-connection';
import { foreground, type SiteTab } from './foreground';
import { Inline } from './inline';
import { hostnamePattern, vaultOrigin } from './origin';
import { getOrigin, Policy } from './policy';
import { object, Peer } from './port';
import { Sites } from './sites';
import type { Toolbar } from './toolbar';
import { Vault } from './vault';
import { Writes } from './writes';

const popups = new Set<Peer>();
const vault = new Vault(() => {
  const event = vault.view().unlocked ? 'changed' : 'locked';
  if (event === 'locked') {
    sites.clear();
    writes.clear();
  } else
    void foreground()
      .then((tab) => sites.activate(tab))
      .catch(() => {});
  for (const peer of popups) void peer.call(event, 2000).catch(() => {});
});
const policy = new Policy(() => sites.clear());
const sites: Sites = new Sites(
  vault,
  policy,
  (document, value) => inline.site(document, value),
  (document) => inline.close(document),
);
const inline: Inline = new Inline(vault, sites, policy);
const writes = new Writes(vault);
void policy.reconcile(false).catch(() => {});

async function hasVaultPermission(origin: string) {
  return browser.permissions.contains(hostGrant(hostnamePattern(origin)));
}

async function requireVault(origin: string | null) {
  if (!origin || !(await hasVaultPermission(origin)))
    throw new Error('Confirm your vault origin in Settings.');
  return origin;
}

browser.runtime.onConnect.addListener((port) => {
  if (port.name === 'transport') {
    connectTransport(port);
    return;
  }
  if (port.name === 'crypto-host') {
    connectCryptoHost(port);
    return;
  }
  if (port.name === 'site') {
    void sites.connect(port).catch(() => port.disconnect());
    return;
  }
  if (port.name === 'menu') {
    inline.connect(port);
    return;
  }
  const source = port.sender;
  if (
    port.name !== 'ui' ||
    source?.id !== browser.runtime.id ||
    source.tab?.incognito ||
    (source.tab && source.frameId !== 0) ||
    !['popup.html', 'settings.html', 'approval.html'].some(
      (page) => source.url === browser.runtime.getURL(page),
    )
  ) {
    port.disconnect();
    return;
  }
  const popup = source.url === browser.runtime.getURL('popup.html');
  const approval = source.url === browser.runtime.getURL('approval.html');
  let viewedSite: SiteTab | null = null;
  let imported: { epoch: number; origin: string } | undefined;
  const peer = new Peer(
    port,
    async (value) => {
      const command = object(value);
      if (approval) {
        if (source.tab?.windowId === undefined) throw new Error('No active Vaultflare review.');
        if (command?.op === 'resume') {
          if (imported) {
            const current = vault.scope();
            if (current.epoch !== imported.epoch) throw new Error('Vault locked.');
          }
          return writes.view();
        }
        if (
          command?.op === 'saveLogin' ||
          command?.op === 'activity' ||
          command?.op === 'sync' ||
          command?.op === 'retryWrite'
        ) {
          const scope = vault.scope(true);
          if (imported?.epoch !== scope.epoch || command.epoch !== scope.epoch)
            throw new Error('No active Vaultflare draft.');
          if (command.op === 'activity') return;
          if (command.op === 'saveLogin') {
            const draft = command.draft;
            command.draft = undefined;
            return writes.save(scope, draft, imported.origin);
          }
          return writes.sync(scope, command.op === 'retryWrite');
        }
        const result = await inline.approve(source.tab.windowId, value);
        if (result && typeof result === 'object' && 'password' in result) {
          const scope = vault.scope();
          imported = { epoch: scope.epoch, origin: result.origin };
          return { ...result, epoch: scope.epoch, labels: vault.labels(scope, result.origin) };
        }
        return result;
      }
      const current = await getOrigin();
      switch (command?.op) {
        case 'origin':
          return {
            origin: current,
            configured: current !== null && (await hasVaultPermission(current)),
          };
        case 'status': {
          if (!popup) throw new Error('Open the Vaultflare toolbar.');
          const [configured, tab] = await Promise.all([
            current !== null && hasVaultPermission(current),
            foreground(),
          ]);
          const site = tab?.origin && tab.origin !== current ? tab.origin : null;
          const flags = await policy.flags(site);
          viewedSite = site ? tab : null;
          const view = vault.view();
          const search = typeof command.search === 'string' ? command.search.slice(0, 500) : '';
          return {
            ...view,
            origin: current,
            configured,
            site,
            flags,
            writes: writes.view(),
            logins: view.unlocked ? vault.labels(vault.scope(), site, search) : [],
          } satisfies Toolbar;
        }
        case 'unlock': {
          if (
            !popup ||
            typeof command.credential !== 'string' ||
            !command.credential ||
            command.credential.length > 2000
          )
            throw new Error('Use the Vaultflare toolbar to unlock.');
          const credential = command.credential;
          command.credential = '';
          await vault.unlock(await requireVault(current), credential);
          return;
        }
        case 'lock':
          vault.lock();
          return;
        case 'sync':
          return writes.sync(vault.scope(true));
        case 'activity':
        case 'saveLogin':
        case 'retryWrite': {
          const scope = vault.scope(true);
          if (!popup || command.epoch !== scope.epoch)
            throw new Error('Vault locked. Reopen the draft.');
          if (command.op === 'activity') return;
          if (command.op === 'retryWrite') return writes.sync(scope, true);
          const draft = command.draft;
          command.draft = undefined;
          return writes.save(scope, draft);
        }
        case 'fill':
          if (!current || !popup || command.epoch !== vault.view().epoch)
            throw new Error('Reopen the Vaultflare toolbar to choose a login.');
          await sites.fromToolbar(current, viewedSite, command.id, command.version);
          return 'Login filled. Vaultflare did not submit the form.';
        case 'siteFlag': {
          const tab = await foreground();
          const key = command.key;
          if (
            !popup ||
            !tab ||
            command.site !== tab.origin ||
            (key !== 'inline' && key !== 'save') ||
            typeof command.enabled !== 'boolean'
          )
            throw new Error('The active site changed. Reopen the toolbar.');
          await policy.setFlag(tab.origin, key, command.enabled, async () => {
            const selected = await foreground();
            if (selected?.id !== tab.id || selected.href !== tab.href)
              throw new Error('The active site changed.');
          });
          await sites.activate(tab);
          return;
        }
        case 'signIn':
          await browser.tabs.create({ url: (await requireVault(current)) + '/', active: true });
          return;
        case 'setOrigin': {
          const next = typeof command.origin === 'string' && vaultOrigin(command.origin);
          if (!next) throw new Error('Confirm the exact vault origin first.');
          await policy.setOrigin(next, () => vault.lock('The vault origin changed.'));
          return;
        }
        default:
          throw new Error('Unknown Vaultflare command.');
      }
    },
    () => {
      popups.delete(peer);
      if (approval && source.tab?.windowId !== undefined) inline.leave(source.tab.windowId);
    },
  );
  if (popup || approval) popups.add(peer);
});
browser.permissions.onRemoved.addListener(() => {
  sites.clear();
  void policy.reconcile(true).catch(() => {});
  void getOrigin().then(async (origin) => {
    if (origin && !(await hasVaultPermission(origin)))
      vault.lock('Confirm the vault host permission in Settings.');
  });
});
