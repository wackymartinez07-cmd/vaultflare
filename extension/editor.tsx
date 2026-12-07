import { useState } from 'react';
import { generatePassword, type GeneratorOptions } from '../src/generator';
import type { Label } from './crypto-contract';
import { vaultOrigin } from './origin';
import type { Peer } from './port';
import { errorText } from './ui';
import type { DraftValues } from './writes';

export type EditorSeed = Partial<DraftValues> & { generate?: boolean; captured?: boolean };
const options: GeneratorOptions = {
  length: 20,
  uppercase: true,
  lowercase: true,
  numbers: true,
  symbols: true,
};
export function Editor({
  initial,
  labels,
  peer,
  epoch,
  close,
  completed,
}: {
  initial: EditorSeed;
  labels: Label[];
  peer: Peer;
  epoch: number;
  close(): void;
  completed(message: string): void;
}) {
  const [originInput, setOrigin] = useState(initial.origin ?? '');
  const [name, setName] = useState(
    initial.name ?? (initial.origin ? new URL(initial.origin).hostname : ''),
  );
  const [username, setUsername] = useState(initial.username ?? '');
  const [password, setPassword] = useState(initial.password);
  const [target, setTarget] = useState(initial.target);
  const [gen, setGen] = useState(options);
  const [showGenerator, setShowGenerator] = useState(!!initial.generate);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const origin = vaultOrigin(originInput);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!origin || busy) return;
        setBusy(true);
        setStatus('');
        const draft: DraftValues = { origin, name, username, password, target };
        setPassword(undefined);
        void peer
          .call<string>({ op: 'saveLogin', epoch, draft }, 120_000)
          .then(completed)
          .catch((e) => {
            setStatus(errorText(e));
            setBusy(false);
          });
        draft.password = undefined;
      }}
    >
      <h2>{target ? 'Update existing login' : 'New login'}</h2>
      <label>
        Destination origin
        <input
          value={originInput}
          readOnly={!!initial.captured || !!initial.target}
          onChange={(event) => {
            setOrigin(event.target.value);
            setTarget(undefined);
          }}
          autoComplete="off"
          spellCheck={false}
          required
        />
      </label>
      {origin && (
        <p>
          {target ? 'Update' : 'Create'} a login for <strong>{origin}</strong>.
        </p>
      )}
      {!initial.target && origin && labels.some((label) => label.origin === origin) && (
        <label>
          Save action
          <select
            value={target?.id ?? ''}
            onChange={(event) => {
              const login = labels.find(
                (label) => label.id === event.target.value && label.origin === origin,
              );
              setTarget(login ? { id: login.id, version: login.version } : undefined);
              if (login) setName(login.name);
            }}
          >
            <option value="">Create a separate login</option>
            {labels
              .filter((label) => label.origin === origin)
              .map((login) => (
                <option key={login.id} value={login.id}>
                  Update {login.name} · {login.username}
                </option>
              ))}
          </select>
        </label>
      )}
      <label>
        Login name
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={200}
          required
          autoComplete="off"
        />
      </label>
      <label>
        Username
        <input
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          maxLength={500}
          autoComplete="off"
        />
      </label>
      <label>
        Password
        <input
          type="password"
          value={password ?? ''}
          onChange={(event) => setPassword(event.target.value)}
          placeholder={target ? 'Leave untouched to keep the existing password' : undefined}
          maxLength={2000}
          autoComplete="off"
        />
      </label>
      <button type="button" disabled={busy} onClick={() => setShowGenerator(!showGenerator)}>
        {showGenerator ? 'Hide generator' : 'Generator options'}
      </button>
      {showGenerator && (
        <fieldset>
          <legend>Password generator</legend>
          <label>
            Length
            <input
              type="number"
              value={gen.length}
              onChange={(event) => setGen({ ...gen, length: event.target.valueAsNumber || 0 })}
              min={8}
              max={128}
            />
          </label>
          {(['uppercase', 'lowercase', 'numbers', 'symbols'] as const).map((key) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={gen[key]}
                onChange={(event) => setGen({ ...gen, [key]: event.target.checked })}
              />{' '}
              {key}
            </label>
          ))}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void peer
                .call({ op: 'activity', epoch })
                .then(() => {
                  setPassword(generatePassword(gen));
                  setStatus('Password generated for this draft.');
                })
                .catch((e) => setStatus(errorText(e)));
            }}
          >
            Generate password
          </button>
        </fieldset>
      )}
      <div className="row">
        <button disabled={busy || !origin}>{target ? 'Save update' : 'Save new login'}</button>
        <button type="button" onClick={close}>
          Cancel draft
        </button>
      </div>
      <p role="status">{status}</p>
    </form>
  );
}
