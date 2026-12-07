import { useEffect, useState } from 'react';
import { browser } from './browser';
import type { Label } from './crypto-contract';
import { object, Peer } from './port';
import { errorText, render } from './ui';

type MenuView = { kind: 'save' | 'inline'; labels: Label[] };
const invitation = Promise.withResolvers<string>();
function receiveInvite(event: MessageEvent) {
  if (window.parent === window || (event.source && event.source !== window.parent)) return;
  const message = object(event.data);
  if (message?.type !== 'vaultflare-invite' || typeof message.challenge !== 'string') return;
  window.removeEventListener('message', receiveInvite);
  invitation.resolve(message.challenge);
}
// The iframe load event can precede React's first effect.
window.addEventListener('message', receiveInvite);
function Menu() {
  const [view, setView] = useState<MenuView>();
  const [peer, setPeer] = useState<Peer>();
  const [status, setStatus] = useState('No active Vaultflare request.');
  useEffect(() => {
    let control: Peer | undefined;
    let disposed = false;
    void invitation.promise.then(async (challenge) => {
      if (disposed) return;
      control = new Peer(browser.runtime.connect({ name: 'menu' }), undefined, () => {
        setView(undefined);
        setStatus('No active Vaultflare request.');
      });
      setPeer(control);
      try {
        const received = await control.call<MenuView>({ op: 'claim', challenge }, 3000);
        if (!disposed) {
          setView(received);
          setStatus('');
        }
      } catch {
        control.close();
      }
    });
    return () => {
      disposed = true;
      control?.close();
    };
  }, []);
  const command = (op: string, login?: Label) =>
    void peer
      ?.call({ op, id: login?.id, version: login?.version })
      .catch((e) => setStatus(errorText(e)));
  return (
    <div
      onKeyDown={(event) => {
        if (!event.nativeEvent.isTrusted || !view) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          command('dismiss');
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const buttons = [...event.currentTarget.querySelectorAll('button')];
          const offset = event.key === 'ArrowDown' ? 1 : -1;
          buttons[
            (buttons.indexOf(document.activeElement as HTMLButtonElement) +
              offset +
              buttons.length) %
              buttons.length
          ]?.focus();
        }
      }}
    >
      {view?.kind === 'save' && (
        <button
          onClick={(e) => {
            if (e.nativeEvent.isTrusted) command('review');
          }}
        >
          Review sign-in with Vaultflare
        </button>
      )}
      {view?.kind === 'inline' && (
        <>
          <h1>Vaultflare logins</h1>
          <ul>
            {view.labels.map((login) => (
              <li key={login.id}>
                <button
                  onClick={(e) => {
                    if (e.nativeEvent.isTrusted) command('review', login);
                  }}
                >
                  {login.name} · {login.username}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {view && (
        <button
          onClick={(e) => {
            if (e.nativeEvent.isTrusted) command('dismiss');
          }}
        >
          Dismiss
        </button>
      )}
      {status && <p role="status">{status}</p>}
    </div>
  );
}
render(<Menu />);
