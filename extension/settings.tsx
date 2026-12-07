import { useEffect, useState } from 'react';
import { browser, hostGrant } from './browser';
import { hostnamePattern, vaultOrigin } from './origin';
import type { Toolbar } from './toolbar';
import { Brand, errorText, render, uiPeer } from './ui';

async function control<T>(request: unknown): Promise<T> {
  const peer = uiPeer();
  try {
    return await peer.call<T>(request);
  } finally {
    peer.close();
  }
}
function Settings() {
  const [value, setValue] = useState('');
  const [configured, setConfigured] = useState(false);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(true);
  const origin = vaultOrigin(value);
  useEffect(() => {
    const readConnection = () => control<Pick<Toolbar, 'origin' | 'configured'>>({ op: 'origin' });
    void readConnection()
      .then(({ origin, configured }) => {
        setValue(origin ?? '');
        setConfigured(configured);
      })
      .catch((e) => setNotice(errorText(e)))
      .finally(() => setBusy(false));
    const onRemoved = () => {
      void readConnection()
        .then(({ configured }) => setConfigured(configured))
        .catch((e) => setNotice(errorText(e)));
    };
    browser.permissions.onRemoved.addListener(onRemoved);
    return () => browser.permissions.onRemoved.removeListener(onRemoved);
  }, []);
  return (
    <>
      <Brand />
      <h2>Vault connection</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!origin || busy) return;
          setBusy(true);
          void browser.permissions
            .request(hostGrant(hostnamePattern(origin)))
            .then((allowed) => {
              if (!allowed) throw new Error('Host permission was not granted.');
              return control({ op: 'setOrigin', origin });
            })
            .then(() => {
              setConfigured(true);
              setNotice(`Connected to ${origin}. Sign in on the website if prompted.`);
            })
            .catch((e) => setNotice(errorText(e)))
            .finally(() => setBusy(false));
        }}
      >
        <label>
          Vault HTTPS origin
          <input
            value={value}
            onChange={(event) => setValue(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <p>
          {origin ? (
            <>
              Allow Vaultflare to connect to <strong>{origin}</strong>.
            </>
          ) : (
            'Enter an HTTPS origin without a path, query, credentials, or fragment.'
          )}
        </p>
        <button disabled={!origin || busy}>Confirm vault origin</button>
      </form>
      <button
        disabled={busy || !configured}
        onClick={() => void control({ op: 'signIn' }).catch((e) => setNotice(errorText(e)))}
      >
        Sign in to Vaultflare
      </button>
      <p role="status">{notice}</p>
    </>
  );
}
if (window.top === window) render(<Settings />);
