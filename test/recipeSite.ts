// A local flight-search page shaped like the Cleartrip case: the From box shows a list of places as
// you type, and Search does nothing useful until a place is picked from that list.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const PLACES = [
  'New Delhi, IN - Indira Gandhi Airport (DEL)',
  'New Delhi Railway Station',
  'New Delhi Metro',
  'Bengaluru, IN - Kempegowda Airport (BLR)',
];

const home = (other: string): string => `<!doctype html><html><head><title>Fly</title></head><body>
<h1>Find flights</h1>
<label for="from">From</label> <input id="from" type="text" autocomplete="off">
<ul id="list" role="listbox"></ul>
<label for="cls">Class</label> <select id="cls"><option>Economy</option><option>Business</option></select>
<button id="search">Search</button>
<button>Book</button> <button>Book</button>
<button id="dead">Nothing</button>
<a href="${other}">Partner site</a>
<label for="pw">Secret word</label> <input id="pw" type="password">
<p id="note"></p>
<script>
const places = ${JSON.stringify(PLACES)};
const box = document.getElementById('from'), list = document.getElementById('list');
let code = '';
box.addEventListener('input', () => {
  code = '';
  list.innerHTML = '';
  if (box.value.length < 2) return;
  for (const place of places.filter((p) => p.toLowerCase().includes(box.value.toLowerCase()))) {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.tabIndex = 0;
    li.textContent = place;
    li.onclick = () => { box.value = place; code = (place.match(/\\((\\w+)\\)/) || [])[1] || place; list.innerHTML = ''; };
    list.appendChild(li);
  }
});
document.getElementById('search').onclick = () => {
  if (!code) { document.getElementById('note').textContent = 'Pick a place from the list first.'; return; }
  location.href = '/results?from=' + encodeURIComponent(code) + '&class=' + encodeURIComponent(document.getElementById('cls').value);
};
</script></body></html>`;

export async function startRecipeSite(): Promise<{ url: string; otherUrl: string; close(): Promise<void> }> {
  let port = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fly.test');
    const send = (html: string): void => void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
    if (url.pathname === '/') return send(home(`http://localhost:${port}/`));
    if (url.pathname === '/results') {
      const from = (url.searchParams.get('from') ?? '').replace(/[^\w ]/g, '');
      const cls = (url.searchParams.get('class') ?? '').replace(/[^\w ]/g, '');
      return send(`<!doctype html><html><head><title>Results</title></head><body><h1>Flights from ${from}</h1><p>${cls} fares</p></body></html>`);
    }
    res.writeHead(404).end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    otherUrl: `http://localhost:${port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
