import { createServer } from 'node:https';
import { createServer as http } from 'node:http';

export async function serveSites(tls) {
  function serve(request, response) {
    const path = new URL(request.url, 'https://127.0.0.1').pathname;
    const login = `<form action="/submitted" method="post"><label>Username <input name="username" autocomplete="username"></label><label>Password <input name="password" type="password" autocomplete="current-password"></label><button type="submit">Sign in</button></form>`;
    const pages = {
      '/username': `<form action="/submitted"><label>Username <input name="username" autocomplete="username"></label><button>Next</button></form>`,
      '/hidden': `<form><input autocomplete="username" hidden><input name="password" type="password" autocomplete="current-password" hidden></form>`,
      '/foreign-action': login.replace('/submitted', 'https://localhost:4192/submitted'),
      '/frame': '<iframe title="Embedded sign-in" src="https://localhost:4192/"></iframe>',
      '/signup': login.replace('current-password', 'new-password'),
      '/blocked': `${login}<script>
        new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node instanceof HTMLIFrameElement) {
                node.remove();
                document.documentElement.dataset.frameBlocked = 'true';
              }
            }
          }
        }).observe(document.documentElement, { childList: true, subtree: true });
      </script>`,
    };
    if (path === '/blocked') response.setHeader('Content-Security-Policy', "frame-src 'none'");
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.end(
      `<!doctype html><title>Synthetic sign-in</title><h1>Synthetic sign-in</h1>${path === '/submitted' ? '<p>Submitted</p>' : (pages[path] ?? login)}`,
    );
  }
  const servers = [createServer(tls, serve), createServer(tls, serve), http(serve)];
  await Promise.all(
    servers.map(
      (server, index) =>
        new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(4191 + index, '127.0.0.1', resolve);
        }),
    ),
  );
  return () => servers.forEach((server) => server.close());
}
