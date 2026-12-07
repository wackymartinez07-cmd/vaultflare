import { describe, expect, it } from 'vitest';
import { requireDocument, requireEpoch } from '../extension/guards';
import { hostnamePattern, httpsOrigin, matchOrigin, vaultOrigin } from '../extension/origin';
import { retainedHost } from '../extension/policy';
import { itemDecision, type ItemWrite } from '../shared/item-reconciliation';
import { MAX_ITEMS, type Metadata, type Snapshot } from '../shared/protocol';

const site = 'https://example.test';
const vault = 'https://vault.test';
describe('extension scope', () => {
  it('normalizes HTTPS origins but never extends trust to another site or port', () => {
    expect(matchOrigin('https://EXAMPLE.test:443/path?q=person@else.test', site)).toBe(true);
    for (const unrelated of [
      undefined,
      '',
      'http://example.test',
      'https://example.test:444',
      'https://login.example.test',
      'https://example.test.evil.test',
      'https://evil.test/example.test',
      'https://example.test@evil.test',
      'https://@example.test',
      'https:///example.test',
      'https://example.test\\@evil.test',
      'chrome://extensions',
    ]) {
      expect(matchOrigin(unrelated, site)).toBe(false);
    }
    expect(httpsOrigin('https://EXAMPLE.test:8443/login')).toBe(`${site}:8443`);
  });
  it('accepts only a bare HTTPS connection origin, independent of hostname grant scope', () => {
    expect(vaultOrigin(`${vault}:8443/`)).toBe(`${vault}:8443`);
    for (const invalid of [
      '',
      `${vault}/abc`,
      `${vault}?`,
      `${vault}#`,
      `https://name@${vault.slice(8)}`,
      'http://vault.test',
    ])
      expect(vaultOrigin(invalid)).toBeNull();
    expect(hostnamePattern(`${site}:8443`)).toBe(hostnamePattern(site));
  });
  it('retains the hostname grant until its last independently opted-in purpose is removed', () => {
    const host = hostnamePattern(site);
    expect(retainedHost(host, null, {})).toBe(false);
    expect(retainedHost(host, null, { [site]: { inline: true, save: false } })).toBe(true);
    expect(retainedHost(host, `${site}:8443`, {})).toBe(true);
    expect(retainedHost(host, vault, { [`${site}:8443`]: { inline: false, save: true } })).toBe(
      true,
    );
    expect(retainedHost(host, vault, { [site]: { inline: true, save: false } })).toBe(true);
    expect(
      retainedHost(host, vault, {
        [site]: { inline: false, save: false },
        'https://different.test': { inline: true, save: true },
      }),
    ).toBe(false);
  });
  it('rejects stale approval on navigation, tab switches, a replaced port, revocation, or lock', () => {
    const selected = { id: 3, windowId: 7, href: `${site}/login`, origin: site };
    expect(() => requireDocument(selected, selected, 2, 2, true)).not.toThrow();
    for (const changed of [
      null,
      { ...selected, id: 4 },
      { ...selected, windowId: 6 },
      { ...selected, href: `${site}/login/step2` },
    ]) {
      expect(() => requireDocument(changed, selected, 2, 2, true)).toThrow('document changed');
    }
    expect(() => requireDocument(selected, selected, 3, 2, true)).toThrow('document changed');
    expect(() => requireDocument(selected, selected, 2, 2, false)).toThrow('document changed');
    const controller = new AbortController();
    expect(() => requireEpoch(1, 2, controller.signal)).toThrow('Vault locked');
    controller.abort();
    expect(() => requireEpoch(1, 1, controller.signal)).toThrow('Vault locked');
  });
});

describe('write receipt', () => {
  const metadata = {
    id: 'e62ba5df-b2af-49a0-9d17-74529eaace7e',
    revision: 1,
    wrappingVersion: 2,
  } as Metadata;
  const data = {
    algorithm: 'AES-256-GCM' as const,
    ciphertext: 'synthetic ciphertext',
    nonce: 'synthetic nonce',
  };
  const attempt: ItemWrite = {
    id: '06235ccb-39b7-4577-8e98-17bd612217ac',
    expectedVersion: 1,
    expectedWrappingVersion: 2,
    committed: false,
    data,
  };
  const loaded = (version: number, stored = data): Snapshot => ({
    metadata,
    items: [{ id: attempt.id, version, data: stored }],
  });
  it('confirms exactly the intended ciphertext or a server receipt, never a coincident version', () => {
    expect(
      itemDecision(
        loaded(2, { nonce: data.nonce, ciphertext: data.ciphertext, algorithm: data.algorithm }),
        attempt,
        false,
      ),
    ).toBe('confirmed');
    expect(itemDecision(loaded(2, { ...data, nonce: 'different' }), attempt, false)).toBe(
      'superseded',
    );
    expect(itemDecision(loaded(3), { ...attempt, committed: true }, false)).toBe('review');
    expect(itemDecision(loaded(2), { ...attempt, rejected: true, data: null }, false)).toBe(
      'review',
    );
  });
  it('permits an identical retry only when the previous version and wrapper still permit it', () => {
    expect(itemDecision(loaded(1), attempt, true)).toBe('pending');
    expect(itemDecision(loaded(1), attempt, false)).toBe('retry');
    expect(
      itemDecision({ ...loaded(1), metadata: { ...metadata, wrappingVersion: 3 } }, attempt, false),
    ).toBe('wrapping');
    const create = { ...attempt, expectedVersion: 0 };
    expect(itemDecision({ metadata, items: [] }, create, false)).toBe('retry');
    const tombstones = Array.from({ length: MAX_ITEMS }, (_, index) => ({
      id: String(index),
      version: 2,
      data: null,
    }));
    expect(itemDecision({ metadata, items: tombstones }, create, false)).toBe('capacity');
  });
});
