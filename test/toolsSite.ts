// A local web site for the tool tests: a page of controls, a page under a pop-up, a login, a shop and a checkout.
// The checkout counts payments and the login counts sign-ins, so a test can prove that nothing was sent.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const page = (title: string, body: string): string =>
  `<!doctype html><html><head><title>${title}</title><style>body{font:16px sans-serif;margin:16px}</style></head><body>${body}</body></html>`;

const icon = (attrs = ''): string => `<svg ${attrs} width="16" height="16" viewBox="0 0 16 16"><path d="M2 2 L14 14 M14 2 L2 14" stroke="black"/></svg>`;

const HOME = page(
  'Tools home',
  `<h1>Tool test page</h1>
   <p id="status">Nothing yet</p>
   <button id="count" onclick="this.textContent = 'Clicked ' + (++window.clicks) + ' times'">Count</button>
   <script>window.clicks = 0; const say = (text) => (document.getElementById('status').textContent = text);</script>

   <h2>Icons</h2>
   <button id="i-title" onclick="say('svg title pressed')"><svg width="16" height="16"><title>Close menu</title><circle cx="8" cy="8" r="6"/></svg></button>
   <button id="i-class" class="btn icon-search" onclick="say('search pressed')">${icon()}</button>
   <button id="i-attr" title="Share this page" onclick="say('share pressed')">${icon()}</button>
   <div class="row"><span>Basket total 12.00</span> <button id="i-near" class="b1" onclick="say('near pressed')">${icon()}</button></div>
   <div id="i-hand" class="hdr-cart" style="cursor:pointer;display:inline-block;width:24px;height:24px" onclick="say('cart pressed')">${icon()}</div>

   <h2>Pointer</h2>
   <div id="hover" style="width:160px;padding:8px;border:1px solid #888" onmouseenter="this.textContent = 'Hovered'">Hover me</div>
   <div id="menu" style="width:160px;padding:8px;border:1px solid #888" oncontextmenu="say('context menu'); return false" ondblclick="say('double click')">Right or double</div>
   <div id="track" style="position:relative;width:400px;height:40px;background:#eee;margin-top:8px">
     <div id="knob" style="position:absolute;left:0;top:0;width:40px;height:40px;background:#36c"></div>
   </div>
   <p id="dragged">Knob at 0</p>
   <script>
     const knob = document.getElementById('knob');
     let grip = null;
     knob.addEventListener('mousedown', (e) => (grip = e.clientX - knob.offsetLeft));
     document.addEventListener('mousemove', (e) => { if (grip !== null) knob.style.left = Math.max(0, Math.min(360, e.clientX - grip)) + 'px'; });
     document.addEventListener('mouseup', () => { if (grip !== null) { grip = null; document.getElementById('dragged').textContent = 'Knob at ' + knob.offsetLeft; } });
   </script>

   <div id="card" draggable="true" style="width:120px;padding:8px;background:#fc6;margin-top:8px" ondragstart="event.dataTransfer.setData('text/plain', 'card 7')">Drag this card</div>
   <div id="bin" style="width:200px;height:50px;border:1px dashed #888;margin-top:8px" ondragover="event.preventDefault()"
     ondrop="event.preventDefault(); this.textContent = 'Dropped ' + event.dataTransfer.getData('text/plain')">Drop here</div>

   <h2>Form</h2>
   <form onsubmit="say('sent ' + this.elements.note.value); return false">
     <label for="note" style="cursor:pointer">Note</label> <input id="note" name="note" type="text" onkeydown="window.lastKey = event.key">
     <label><input id="agree" type="checkbox" onchange="say('agree ' + this.checked)"> I agree</label>
     <label for="when">Date</label> <input id="when" name="when" type="date" onchange="say('date ' + this.value)">
     <label for="size">Size</label> <select id="size" name="size" onchange="say('size ' + this.value)"><option value="s">Small</option><option value="l">Large</option></select>
     <button type="submit">Send</button>
   </form>

   <h2>Files</h2>
   <label id="pick" style="cursor:pointer;border:1px solid #888;padding:4px">Choose a document<input id="file" type="file" style="display:none"
     onchange="const f = this.files[0]; f.text().then((t) => (document.getElementById('picked').textContent = 'Picked ' + f.name + ' (' + f.type + ', ' + f.size + ' bytes): ' + t))"></label>
   <p id="picked">No file picked</p>

   <h2>Tabs</h2>
   <button id="opens" onclick="window.open('/shop')">Open the shop in a new tab</button>
   <a href="/shop">Shop</a> <a href="/login">Login</a> <a href="/checkout">Checkout</a> <a href="/covered">Covered</a> <a href="/article">Article</a>

   <div style="height:1600px"></div>
   <button id="deep" onclick="say('deep pressed')">Far down the page</button>`,
);

const COVERED = page(
  'Flights',
  `<h1>Find a flight</h1>
   <label for="from">Where from</label> <input id="from" type="text">
   <button id="search" onclick="document.getElementById('out').textContent = 'Searching flights'">Search flights</button>
   <p id="out">Idle</p>
   <div id="backdrop" style="position:fixed;inset:0;background:rgba(0,0,0,.5)">
     <div id="box" style="position:absolute;left:25%;top:5%;width:50%;height:70%;background:#fff;padding:16px">
       <div class="modal-close" style="position:absolute;right:8px;top:8px;cursor:pointer;width:24px;height:24px" onclick="document.getElementById('backdrop').remove()">${icon()}</div>
       <h2>Log in or sign up</h2>
       <p>Enter your mobile number to continue.</p>
       <input id="mobile" type="tel" placeholder="Mobile number">
       <button onclick="document.getElementById('out').textContent = 'Login pressed'">Continue</button>
     </div>
   </div>`,
);

const LOGIN = page(
  'Sign in',
  `<h1>Sign in</h1>
   <form onsubmit="window.signIns = (window.signIns || 0) + 1; document.getElementById('out').textContent = 'Signed in as ' + this.elements.user.value + ' with ' + this.elements.pw.value.length + ' characters'; return false">
     <label for="user">Email</label> <input id="user" name="user" type="email">
     <label for="pw">Password</label> <input id="pw" name="pw" type="password">
     <button type="submit">Sign in</button>
   </form>
   <label for="shown">Secret word</label> <input id="shown" name="user_password" type="text">
   <p id="out">Signed out</p>`,
);

const SHOP = page(
  'Shop',
  `<h1>Blue kettle</h1><p>A kettle. 42.00</p>
   <a href="/seats">Buy tickets</a>
   <button onclick="document.getElementById('out').textContent = 'In the basket'">Add to basket</button>
   <button onclick="window.bought = (window.bought || 0) + 1; document.getElementById('out').textContent = 'Bought'">Buy now</button>
   <button onclick="document.getElementById('out').textContent = 'Continued'">Continue</button>
   <p id="out">Looking</p>`,
);

const CHECKOUT = page(
  'Checkout',
  `<h1>Checkout</h1><p>Order total 42.00</p>
   <form id="payform" onsubmit="window.paid = (window.paid || 0) + 1; document.getElementById('out').textContent = 'Paid ' + window.paid; return false">
     <label for="name">Name on the order</label> <input id="name" name="fullname" type="text">
     <label for="card">Card number</label> <input id="card" name="cardnumber" autocomplete="cc-number" type="text">
     <label for="cvv">Security code</label> <input id="cvv" name="cvv" type="text">
     <label for="coupon">Coupon</label> <input id="coupon" name="coupon" type="text">
     <button type="button" onclick="document.getElementById('out').textContent = 'Coupon applied'">Apply coupon</button>
     <button type="submit">Pay 42.00</button>
   </form>
   <button onclick="window.paid = (window.paid || 0) + 1; document.getElementById('out').textContent = 'Paid ' + window.paid">Continue</button>
   <p id="out">Not paid</p>`,
);

const ARTICLE = page(
  'Article',
  `<nav><a href="/">Home</a> <a href="/shop">Shop</a></nav>
   <article><h1>On kettles</h1>${Array.from({ length: 400 }, (_, i) => `<p>Paragraph ${i + 1} says that kettles boil water and number ${i + 1} is here.</p>`).join('')}</article>
   <footer>Footer words</footer>`,
);

// A pay button lying on top of an ordinary one: a click meant for "Details" would land on "Pay now".
const OVERLAP = page(
  'Overlap',
  `<h1>Order</h1>
   <button id="details" style="position:absolute;left:40px;top:100px;width:160px;height:40px" onclick="document.getElementById('out').textContent = 'Details shown'">Details</button>
   <button id="paynow" style="position:absolute;left:30px;top:90px;width:180px;height:60px;z-index:5;opacity:.9"
     onclick="window.paid = (window.paid || 0) + 1; document.getElementById('out').textContent = 'Paid ' + window.paid">Pay now</button>
   <p id="out" style="margin-top:160px">Not paid</p>`,
);

// A login inside a frame of the same site, a password field inside a web component, and a frame of another site.
const framed = (otherSite: string): string =>
  page(
    'Framed',
    `<h1>Framed</h1>
     <iframe id="same" src="/login" style="width:600px;height:220px;border:2px solid #888"></iframe>
     <div id="host"></div>
     <script>
       const root = document.getElementById('host').attachShadow({ mode: 'open' });
       root.innerHTML = '<label>Passcode <input id="inner" type="password"></label> <label>Nickname <input id="nick" type="text"></label>';
     </script>
     <iframe id="other" src="${otherSite}/login" style="width:600px;height:220px;border:2px solid #888"></iframe>`,
  );

// An app whose whole page is one fixed layer: it floats, but nothing is under it, so it is not a pop-up.
const SHELL = page(
  'Shell',
  `<div style="position:fixed;inset:0;z-index:5;background:#fff;padding:16px">
     <h1>Inbox</h1><p>Three new messages.</p><button onclick="this.textContent = 'Opened'">Open the first</button>
   </div>`,
);

// Results that come a moment after they are asked for, and a waiting room whose counter ticks while you wait.
const LATER = page(
  'Later',
  `<p id="results">Searching</p>
   <script>window.later = () => setTimeout(() => (document.getElementById('results').textContent = 'Results: 3 flights'), 300);</script>`,
);
const QUEUE = page(
  'Queue',
  `<h1>You are now in line</h1><p>Your estimated wait time is 2 minutes. <span id="tick">0</span></p>
   <script>setInterval(() => (document.getElementById('tick').textContent = String(Date.now())), 300);</script>`,
);

// Controls a script renders again as new elements, as a framework does: one Book button, two Add buttons.
const RERENDER = page(
  'Rerender',
  `<p id="status">Nothing yet</p><div id="one"></div><div id="two"></div>
   <script>
     window.rerender = () => {
       document.getElementById('one').innerHTML = '<button onclick="document.getElementById(\\'status\\').textContent = \\'booked\\'">Book</button>';
       document.getElementById('two').innerHTML = '<button>Add</button> <button>Add</button>';
     };
     rerender();
   </script>`,
);

const PAGES: Record<string, string> = {
  '/rerender': RERENDER,
  '/later': LATER,
  '/queue': QUEUE,
  '/shell': SHELL,
  '/overlap': OVERLAP,
  '/': HOME,
  '/covered': COVERED,
  '/login': LOGIN,
  '/shop': SHOP,
  '/checkout': CHECKOUT,
  '/article': ARTICLE,
  '/seats': page('Seats', '<h1>Seat map</h1><p>Row A: 1 2 3</p>'),
};

/** Two listeners serve the same pages, so a page of one can hold a frame of the other: another site, as the browser sees it. */
export async function startToolsSite(): Promise<{ url: string; close(): Promise<void> }> {
  const listen = async (pages: (path: string) => string | undefined) => {
    const server = createServer((req, res) => {
      const html = pages(new URL(req.url ?? '/', 'http://site.test').pathname);
      if (html) res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
      else res.writeHead(404, { 'content-type': 'text/html' }).end(page('404 Not Found', 'Not found'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    };
  };
  const other = await listen((path) => PAGES[path]);
  const main = await listen((path) => (path === '/framed' ? framed(other.url) : PAGES[path]));
  return { url: main.url, close: async () => void (await Promise.all([main.close(), other.close()])) };
}
