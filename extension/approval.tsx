import { useEffect, useState } from 'react';
import type { Label } from './crypto-contract';
import { Editor } from './editor';
import type { ApprovalView, DraftImport } from './inline';
import type { Peer } from './port';
import type { WriteState } from './writes';
import { Brand, errorText, render, uiPeer } from './ui';

type Imported = DraftImport & { epoch: number; labels: Label[] };
function Approval() {
  const [view, setView] = useState<ApprovalView>();
  const [imported, setImported] = useState<Imported>();
  const [epoch, setEpoch] = useState<number>();
  const [writes, setWrites] = useState<WriteState>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [peer, setPeer] = useState<Peer>();
  useEffect(() => {
    const clear = () => {
      setImported(undefined);
      setView(undefined);
      setEpoch(undefined);
      setWrites(undefined);
      setStatus('Vault locked.');
    };
    const control = uiPeer((event) => {
      if (event === 'locked') clear();
    }, clear);
    setPeer(control);
    void control
      .call<ApprovalView>({ op: 'review' })
      .then(setView)
      .catch((e) => setStatus(errorText(e)));
    const resumed = () => {
      if (!document.hidden)
        void control.call<WriteState>({ op: 'resume' }).then(setWrites).catch(clear);
    };
    document.addEventListener('visibilitychange', resumed);
    return () => {
      document.removeEventListener('visibilitychange', resumed);
      control.close();
    };
  }, []);
  function reconcile(retry: boolean) {
    if (!peer) return;
    setBusy(true);
    void peer
      .call<string>({ op: retry ? 'retryWrite' : 'sync', epoch }, 120_000)
      .then(async (message) => {
        setStatus(message);
        setWrites(await peer.call<WriteState>({ op: 'resume' }));
      })
      .catch((e) => setStatus(errorText(e)))
      .finally(() => setBusy(false));
  }
  return (
    <>
      <Brand />
      <h2>{view?.kind === 'save' ? 'Review a sign-in' : 'Approve fill'}</h2>
      {view && (
        <>
          <p>
            Destination: <strong>{view.origin}</strong>
          </p>
          {view.login && (
            <p>
              {view.login.name} · {view.login.username}
            </p>
          )}
        </>
      )}
      {view && !imported && (
        <button
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void peer
              ?.call<Imported | string>({ op: 'confirm' })
              .then((result) => {
                if (typeof result === 'string') {
                  setStatus(result);
                  window.close();
                } else {
                  setImported(result);
                  setEpoch(result.epoch);
                  setView(undefined);
                }
              })
              .catch((e) => setStatus(errorText(e)))
              .finally(() => setBusy(false));
          }}
        >
          {view.kind === 'save' ? 'Use this form' : 'Fill'}
        </button>
      )}
      {imported && peer && (
        <Editor
          initial={{ ...imported, captured: true }}
          labels={imported.labels}
          epoch={imported.epoch}
          peer={peer}
          close={() => window.close()}
          completed={(message) => {
            setImported(undefined);
            setStatus(message);
            void peer
              .call<WriteState>({ op: 'resume' })
              .then(setWrites)
              .catch(() => setWrites(undefined));
          }}
        />
      )}
      {!imported && epoch !== undefined && writes?.uncertain && (
        <div className="row">
          <button disabled={busy} onClick={() => reconcile(false)}>
            Sync
          </button>
          {writes.retryable && (
            <button disabled={busy} onClick={() => reconcile(true)}>
              Retry exact encrypted write
            </button>
          )}
        </div>
      )}
      <button
        onClick={() => {
          if (!busy) void peer?.call({ op: 'cancel' }).catch(() => {});
          window.close();
        }}
      >
        Cancel
      </button>
      <p role="status">{status}</p>
    </>
  );
}
if (window.top === window) render(<Approval />);
