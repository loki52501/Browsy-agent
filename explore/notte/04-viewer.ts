// Live viewer: start a session on a login page and serve local redirects to its signed viewer URLs,
// so a browser can open them without the signed URL ever being printed. Stops the session on /stop or after 8 minutes.
import { createServer } from 'node:http';
import { api, print, save, shape } from './lib.ts';

const s = await api('POST', '/sessions/start', { proxies: false, idle_timeout_minutes: 5, max_duration_minutes: 10, viewport_width: 1280, viewport_height: 800, tags: { probe: 'browsy-explore' } }, { log: '04-viewer' });
const id = s.body.session_id;
const viewer = s.body.viewer_url as string;
await api('POST', `/sessions/${id}/page/execute`, { type: 'goto', url: 'https://the-internet.herokuapp.com/login' }, { log: '04-viewer' });

const share = await api('POST', `/sessions/${id}/shares`, { expires_in_minutes: 30 }, { log: '04-viewer' });
save('04-share-create.json', { status: share.status, body: share.body ?? share.text.slice(0, 500), shape: shape(share.body) });
const shares = await api('GET', `/sessions/${id}/shares`, undefined, { log: '04-viewer' });
save('04-share-list.json', { status: shares.status, body: shares.body, shape: shape(shares.body) });
const shareUrl: string | undefined = share.body?.url ?? share.body?.share_url ?? share.body?.viewer_url;

const withParams = (u: string, p: Record<string, string>) => {
  const url = new URL(u);
  for (const [k, v] of Object.entries(p)) url.searchParams.set(k, v);
  return url.href;
};
const viewerUrl = new URL(viewer);
save('04-viewer-url-anatomy.json', { origin: viewerUrl.origin, path: viewerUrl.pathname, params: [...viewerUrl.searchParams.keys()], ws_param_decoded_origin: (() => { try { return new URL(viewerUrl.searchParams.get('ws')!).origin + new URL(viewerUrl.searchParams.get('ws')!).pathname.replace(/[^/]{20,}/g, '<masked>'); } catch { return 'not a url'; } })(), jwt_parts: viewerUrl.searchParams.get('jwt')?.split('.').length });
// Decode the JWT payload (not the signature) for its claims and lifetime.
try {
  const payload = JSON.parse(Buffer.from(viewerUrl.searchParams.get('jwt')!.split('.')[1]!, 'base64url').toString());
  save('04-viewer-jwt-claims.json', Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, typeof v === 'number' ? v : typeof v === 'string' && v.length > 40 ? `<${v.length} chars>` : v])));
} catch (e) {
  save('04-viewer-jwt-claims.json', { error: String(e) });
}

const routes: Record<string, () => string | undefined> = {
  '/full': () => viewer,
  '/i1': () => withParams(viewer, { mode: 'theatre', interactive: '1' }),
  '/i0': () => withParams(viewer, { mode: 'theatre', interactive: '0' }),
  '/min': () => withParams(viewer, { mode: 'embed-minimal', interactive: '1' }),
  '/share': () => shareUrl,
};
let done = false;
const finish = async () => {
  if (done) return;
  done = true;
  if (share.body?.id) await api('DELETE', `/sessions/${id}/shares/${share.body.id}`, undefined, { log: '04-viewer' });
  const st = await api('DELETE', `/sessions/${id}/stop`, undefined, { log: '04-viewer' });
  print('stopped', { status: st.status, close_reason: st.body?.close_reason });
  server.close();
  setTimeout(() => process.exit(0), 200);
};
const server = createServer(async (req, res) => {
  const path = (req.url ?? '/').split('?')[0]!;
  if (routes[path]) {
    const to = routes[path]!();
    if (!to) return void res.writeHead(404).end('no url');
    res.writeHead(302, { location: to }).end();
    return;
  }
  if (path === '/embed') {
    // The real embed case: our page, Notte's viewer in an iframe. ?interactive=0|1&mode=...
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    const src = withParams(viewer, { mode: q.get('mode') ?? 'theatre', interactive: q.get('interactive') ?? '1' });
    res.writeHead(200, { 'content-type': 'text/html' }).end(
      `<!doctype html><title>embed probe</title><body style="margin:0;background:#222"><iframe src="${src.replace(/"/g, '&quot;')}" style="width:100vw;height:100vh;border:0" allow="clipboard-read; clipboard-write"></iframe></body>`,
    );
    return;
  }
  if (path === '/state') {
    const o = await api('POST', `/sessions/${id}/page/execute`, { type: 'evaluate_js', code: `JSON.stringify({u: document.querySelector('#username')?.value, url: location.href, flash: document.querySelector('#flash')?.innerText?.trim()})` });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(o.body?.data ?? o.body));
    return;
  }
  if (path === '/reset') {
    await api('POST', `/sessions/${id}/page/execute`, { type: 'goto', url: 'https://the-internet.herokuapp.com/login' });
    res.writeHead(200).end('reset');
    return;
  }
  if (path === '/stop') {
    res.writeHead(200).end('stopping');
    await finish();
    return;
  }
  if (path === '/same') {
    // Same viewer, served through this origin, so a test browser can click into the frame.
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    const src = new URL(withParams(viewer, { mode: q.get('mode') ?? 'full', interactive: q.get('interactive') ?? '1' }));
    res.writeHead(200, { 'content-type': 'text/html' }).end(
      `<!doctype html><title>same-origin probe</title><body style="margin:0"><iframe src="${(src.pathname + src.search).replace(/"/g, '&quot;')}" style="width:100vw;height:100vh;border:0"></iframe></body>`,
    );
    return;
  }
  // Anything else is proxied to the console origin (the viewer's own assets and calls).
  const upstream = await fetch('https://console.notte.cc' + (req.url ?? '/'), { method: req.method, headers: { accept: req.headers.accept ?? '*/*' } }).catch(() => undefined);
  if (!upstream) return void res.writeHead(502).end();
  const headers: Record<string, string> = {};
  upstream.headers.forEach((v, k) => {
    if (!/^(content-encoding|content-length|transfer-encoding|content-security-policy|x-frame-options|connection)$/i.test(k)) headers[k] = v;
  });
  res.writeHead(upstream.status, headers).end(Buffer.from(await upstream.arrayBuffer()));
});
server.listen(8765, () => print('viewer redirector on http://localhost:8765', { session: id, share_status: share.status, routes: Object.keys(routes) }));
setTimeout(finish, 8 * 60_000);
