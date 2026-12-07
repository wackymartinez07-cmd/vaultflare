// Online-only PWA. No vault, authentication, HTML, or script caches.
// An empty fetch listener permits install on browsers that require one.
self.addEventListener('fetch', () => {});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key)))));
});
