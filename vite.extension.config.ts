import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = resolve('extension');
const outDir = resolve('build/extensions/chromium');

export default defineConfig(({ mode }) => ({
  root,
  base: './',
  publicDir: false,
  plugins: [react()],
  build: {
    outDir,
    emptyOutDir: mode !== 'crypto-host',
    target: 'es2022',
    sourcemap: false,
    ...(mode === 'crypto-host'
      ? {
          lib: {
            entry: resolve(root, 'crypto-host.ts'),
            name: 'VaultflareCrypto',
            formats: ['iife'],
            fileName: () => 'crypto-host.js',
          },
        }
      : {
          rolldownOptions: {
            input: ['popup', 'settings', 'menu', 'approval'].map((page) =>
              resolve(root, `${page}.html`),
            ),
          },
        }),
  },
}));
