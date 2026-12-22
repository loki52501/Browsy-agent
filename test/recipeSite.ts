// A local flight-search page shaped like the Cleartrip case: the From box shows a list of places as
// you type, and Search does nothing useful until a place is picked from that list. As on Cleartrip, a
// fare button just under the box and a hotel link further down already hold a city's name before any
// typing. `?plain=1` lists the places as plain text with no role, as Cleartrip does; `?popup=1` covers
// the page with a pop-up a moment after it loads, closed by its "close (icon)" button; `?many=1` adds 25
// links holding "Delhi", more than the page search's usual 20 results, as Cleartrip's route links do.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const PLACES = [
  'New Delhi, IN - Indira Gandhi Airport (DEL)',
  'New Delhi Railway Station',
  'New Delhi Metro',
  'Bengaluru, IN - Kempegowda Airport (BLR)',
];

const home = (other: string, plain: boolean, popup: boolean, many: boolean): string => `<!doctype html><html><head><title>Fly</title></head><body>
<h1>Find flights</h1>
<label for="from">From</label> <input id="from" type="text" autocomplete="off">
<div><button id="fare">Fares from New Delhi ₹3,999</button></div>
<div id="list"${plain ? '' : ' role="listbox"'}></div>
<label for="cls">Class</label> <select id="cls"><option>Economy</option><option>Business</option></select>
<button id="search">Search</button>
<button>Book</button> <button>Book</button>
<button id="dead">Nothing</button>
<a href="${other}">Partner site</a>
<label for="pw">Secret word</label> <input id="pw" type="password">
<p id="note"></p>
<div style="height:1500px"></div><a href="/hotels">Hotels in New Delhi</a>
${many ? Array.from({ length: 25 }, (_, n) => `<a href="/deals/${n}">Delhi deal ${n + 1}</a>`).join(' ') : ''}
<div id="popup" hidden style="position:fixed;inset:0;background:#fffe;z-index:10"><p>Log in for the best fares</p><button aria-label="close (icon)" onclick="this.parentElement.remove()">×</button></div>
<script>
const plain = ${plain}, popup = ${popup};
if (popup) setTimeout(() => { const p = document.getElementById('popup'); if (p) p.hidden = false; }, 400);
const places = ${JSON.stringify(PLACES)};
const box = document.getElementById('from'), list = document.getElementById('list');
let code = '';
box.addEventListener('input', () => {
  code = '';
  list.innerHTML = '';
  if (box.value.length < 2) return;
  for (const place of places.filter((p) => p.toLowerCase().includes(box.value.toLowerCase()))) {
    const li = document.createElement(plain ? 'p' : 'div');
    if (!plain) { li.setAttribute('role', 'option'); li.tabIndex = 0; }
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
    if (url.pathname === '/') return send(home(`http://localhost:${port}/`, url.searchParams.has('plain'), url.searchParams.has('popup'), url.searchParams.has('many')));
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
