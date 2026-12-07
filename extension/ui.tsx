import { createRoot } from 'react-dom/client';
import type { ReactNode } from 'react';
import { browser } from './browser';
import { Peer } from './port';
import './style.css';

export function render(node: ReactNode) {
  createRoot(document.getElementById('root')!).render(node);
}
export function Brand() {
  return (
    <header>
      <img src={browser.runtime.getURL('icon.svg')} alt="" />
      <h1>Vaultflare</h1>
    </header>
  );
}
export function uiPeer(onEvent?: (value: unknown) => unknown, onClose?: () => void) {
  return new Peer(browser.runtime.connect({ name: 'ui' }), onEvent, onClose);
}
export function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'The operation failed.';
}
