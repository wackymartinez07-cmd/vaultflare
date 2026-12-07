import { useEffect, useRef, useState } from 'react';
import { browser, hostGrant } from './browser';
import { Editor, type EditorSeed } from './editor';
import { hostnamePattern } from './origin';
import type { Peer } from './port';
import type { Toolbar } from './toolbar';
import { Brand, errorText, render, uiPeer } from './ui';

function Popup() {
  const [view, setView] = useState<Toolbar>();
  const [search, setSearch] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [disconnected, setDisconnected] = useState(false);
  const [draft, setDraft] = useState<EditorSeed>();
  const input = useRef<HTMLInputElement>(null);
  const peer = useRef<Peer | null>(null);
  const refreshId = useRef(0);
  const currentSearch = useRef('');
  const refresh = async () => {
    const id = ++refreshId.current;
    const next = await peer.current?.call<Toolbar>({ op: 'status', search: currentSearch.current });
    if (id === refreshId.current && next) setView(next);
  };
  useEffect(() => {
    const controller = uiPeer(
      (event) => {
        if (event === 'locked') {
          refreshId.current++;
          if (input.current) input.current.value = '';
          setSearch('');
          currentSearch.current = '';
          setDraft(undefined);
          setView(undefined);
        }
        void refresh().catch((e) => setNotice(errorText(e)));
      },
      () => {
        refreshId.current++;
        if (input.current) input.current.value = '';
        setView(undefined);
        setDraft(undefined);
        setDisconnected(true);
      },
    );
    peer.current = controller;
    void refresh().catch((e) => setNotice(errorText(e)));
    const resumed = () => {
      if (!document.hidden) void refresh().catch((e) => setNotice(errorText(e)));
    };
    document.addEventListener('visibilitychange', resumed);
    return () => {
      document.removeEventListener('visibilitychange', resumed);
      peer.current = null;
      controller.close();
    };
  }, []);
  function run(op: string, extra: object = {}) {
    setNotice('');
    setBusy(true);
    void peer.current
      ?.call<string | null>({ op, epoch: view?.epoch, ...extra }, 120_000)
      .then((message) => {
        if (message) setNotice(message);
        return refresh();
      })
      .catch((e) => setNotice(errorText(e)))
      .finally(() => setBusy(false));
  }
  const settings = (
    <a href={browser.runtime.getURL('settings.html')} target="_blank" rel="noreferrer">
      Settings
    </a>
  );
  return (
    <>
      <Brand />
      {disconnected ? (
        <p>Vault locked. Reopen the toolbar to reconnect.</p>
      ) : !view ? (
        <p>Checking Vaultflare…</p>
      ) : !view.configured || !view.unlocked ? (
        <>
          <p>{view.origin}</p>
          <p>{view.reason}</p>
          {view.configured ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (window.top !== window || !input.current?.value || busy) return;
                const credential = input.current.value;
                input.current.value = '';
                run('unlock', { credential });
              }}
            >
              <label>
                Master password
                <input ref={input} type="password" autoComplete="off" required maxLength={2000} />
              </label>
              <button disabled={busy}>Unlock Vaultflare</button>
            </form>
          ) : (
            <p>Confirm your vault origin in Settings.</p>
          )}
          <div className="row">
            <button disabled={busy || !view.configured} onClick={() => run('signIn')}>
              Sign in to Vaultflare
            </button>
            {settings}
          </div>
        </>
      ) : (
        <>
          <p>{view.site ?? 'No HTTPS login site in the active tab.'}</p>
          <div className="row">
            <button disabled={busy} onClick={() => run('sync')}>
              Sync
            </button>
            <button onClick={() => run('lock')}>Lock</button>
            {settings}
          </div>
          {view.writes.uncertain ? (
            <p>Check the outcome of the previous save before writing again.</p>
          ) : (
            <div className="row">
              <button disabled={busy} onClick={() => setDraft({ origin: view.site ?? '' })}>
                New login
              </button>
              <button
                disabled={busy}
                onClick={() => setDraft({ origin: view.site ?? '', generate: true })}
              >
                Generate
              </button>
            </div>
          )}
          {view.writes.retryable && (
            <button disabled={busy} onClick={() => run('retryWrite')}>
              Retry exact encrypted write
            </button>
          )}
          {draft && peer.current && (
            <Editor
              initial={draft}
              key={view.epoch}
              epoch={view.epoch}
              labels={view.logins}
              peer={peer.current}
              close={() => setDraft(undefined)}
              completed={(message) => {
                setDraft(undefined);
                setNotice(message);
                void refresh().catch((error) => setNotice(errorText(error)));
              }}
            />
          )}
          {view.site && (
            <section aria-label="Site permissions">
              {(['inline', 'save'] as const).map((key) => (
                <label key={key}>
                  <input
                    type="checkbox"
                    checked={view.flags[key]}
                    disabled={busy}
                    onChange={(event) => {
                      if (!view.site) return;
                      const site = view.site;
                      const enabled = event.target.checked;
                      if (!enabled) {
                        run('siteFlag', { key, enabled, site });
                        return;
                      }
                      setBusy(true);
                      void browser.permissions
                        .request(hostGrant(hostnamePattern(site)))
                        .then((allowed) => {
                          if (allowed) run('siteFlag', { key, enabled, site });
                          else {
                            setNotice('Site permission was not granted.');
                            setBusy(false);
                          }
                        })
                        .catch((e) => {
                          setNotice(errorText(e));
                          setBusy(false);
                        });
                    }}
                  />{' '}
                  {key === 'inline'
                    ? 'Inline suggestions on this site'
                    : 'Offer to save on this site'}
                </label>
              ))}
            </section>
          )}
          <section>
            <label>
              Search vault
              <input
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  currentSearch.current = event.target.value;
                  void refresh().catch((e) => setNotice(errorText(e)));
                }}
                autoComplete="off"
              />
            </label>
            <h2>{search.trim() ? 'Search results' : 'Logins for this site'}</h2>
            {view.logins.length ? (
              <ul>
                {view.logins.map((login) => (
                  <li key={login.id}>
                    <strong>{login.name}</strong>
                    <br />
                    <small>
                      {login.username} {search.trim() && login.origin}
                    </small>
                    <br />
                    <button
                      disabled={busy || !view.site || login.origin !== view.site}
                      onClick={() => run('fill', { id: login.id, version: login.version })}
                    >
                      Fill
                    </button>
                    {login.origin && (
                      <button
                        disabled={busy || view.writes.uncertain}
                        onClick={() =>
                          setDraft({
                            origin: login.origin!,
                            name: login.name,
                            username: login.username,
                            target: { id: login.id, version: login.version },
                          })
                        }
                      >
                        Update
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p>No matching logins.</p>
            )}
          </section>
        </>
      )}
      <p role="status">{notice}</p>
    </>
  );
}
if (window.top === window) render(<Popup />);
