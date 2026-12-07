import { bootstrap, metadata, request, snapshot } from '../src/api';
import { idSchema, mutateSchema, sessionSchema } from '../shared/protocol';
import { browser } from './browser';
import { httpsOrigin } from './origin';
import { object, Peer } from './port';

if (window.top === window && httpsOrigin(location.href) && !location.pathname.startsWith('/api/')) {
  const href = location.href;
  let departed = false;
  const guard = () => {
    if (departed || !peer.alive || location.href !== href)
      throw new Error('Vault transport document changed.');
  };
  const peer = new Peer(browser.runtime.connect({ name: 'transport' }), async (value) => {
    guard();
    const command = object(value);
    if (command?.op === 'bootstrap') return bootstrap();
    const session = sessionSchema.parse(command?.session);
    switch (command?.op) {
      case 'metadata':
        return metadata(session);
      case 'snapshot':
        return snapshot(session, idSchema.parse(command.vaultId), guard);
      case 'putItem': {
        const id = idSchema.parse(command.id);
        const input = mutateSchema.parse(command.input);
        await request(session, `/vault/items/${id}`, input);
        return;
      }
      default:
        throw new Error('Unsupported vault transport operation.');
    }
  });
  // The browser disconnects the port on unload. Do not call into extension IPC
  // from pagehide: Gecko can wait on the same document teardown.
  window.addEventListener(
    'pagehide',
    () => {
      departed = true;
    },
    { once: true },
  );
}
