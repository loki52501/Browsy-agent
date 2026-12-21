// A tiny local web site for browser tests: a home page with a link, a search form and a select.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const page = (title: string, body: string): string =>
  `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

const escape = (text: string): string => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export async function startSite(): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://site.test');
    const send = (html: string): void => void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
    if (url.pathname === '/') {
      return send(
        page(
          'Home',
          `<h1>Welcome to the test shop</h1>
           <a href="/about">About us</a>
           <form action="/search" method="get">
             <label for="q">Search</label> <input id="q" name="q" type="text">
             <select name="colour" aria-label="Colour"><option value="r">Red</option><option value="b">Blue</option></select>
             <button type="submit">Go</button>
           </form>
           <a href="/about" style="display:none">Hidden link</a>
           <button id="counter" onclick="this.textContent = 'Clicked ' + (++window.clicks) + ' times'">Count</button>
           <script>window.clicks = 0</script>`,
        ),
      );
    }
    if (url.pathname === '/about') return send(page('About', '<h1>About page</h1><p>We sell test things.</p><a href="/">Home</a>'));
    if (url.pathname === '/search') {
      const q = url.searchParams.get('q') ?? '';
      const colour = url.searchParams.get('colour') ?? '';
      return send(page('Results', `<p>You searched for: ${escape(q)}</p><p>Colour: ${escape(colour)}</p><a href="/">Home</a>`));
    }
    res.writeHead(404, { 'content-type': 'text/html' }).end(page('404 Not Found', 'Not found'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
