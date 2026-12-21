// Notte Functions on the wire: create (multipart upload), run (blocking and streamed), read run, list, delete.
import { readFileSync } from 'node:fs';
import { api, BASE, KEY, print, save, shape } from './lib.ts';

const log = '09-function';
const out: any = {};
let fid = '';
try {
  const form = new FormData();
  form.append('file', new Blob([readFileSync(new URL('./fn_probe.py', import.meta.url))], { type: 'text/x-python' }), 'fn_probe.py');
  form.append('name', 'browsy-explore-probe');
  form.append('description', 'Exploration probe; deleted after the run.');
  const t0 = performance.now();
  const c = await fetch(`${BASE}/functions`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: form });
  const ctext = await c.text();
  out.create = { status: c.status, ms: Math.round(performance.now() - t0), body: (() => { try { return JSON.parse(ctext); } catch { return ctext.slice(0, 800); } })() };
  fid = out.create.body?.function_id ?? '';
  if (!fid) throw new Error('no function id');

  const run = async (stream: boolean) => {
    const t = performance.now();
    const r = await fetch(`${BASE}/functions/${fid}/runs/start`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'x-notte-api-key': KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ function_id: fid, variables: { url: 'https://example.com' }, stream }),
    });
    const text = await r.text();
    return { status: r.status, redirected: r.redirected, finalHost: new URL(r.url).host, contentType: r.headers.get('content-type'), ms: Math.round(performance.now() - t), body: (() => { try { return JSON.parse(text); } catch { return text.slice(0, 2500); } })() };
  };
  out.runBlocking = await run(false);
  out.runBlockingShape = shape(out.runBlocking.body);
  out.runStreamed = await run(true);

  const runId = out.runBlocking.body?.function_run_id ?? out.runBlocking.body?.run_id;
  if (runId) {
    const g = await api('GET', `/functions/${fid}/runs/${runId}`, undefined, { log });
    out.runGet = { status: g.status, shape: shape(g.body), body: g.body };
  }
  const runs = await api('GET', `/functions/${fid}/runs`, undefined, { log });
  out.runsList = { status: runs.status, shape: shape(runs.body) };
  const f = await api('GET', `/functions/${fid}`, undefined, { log });
  out.functionGet = { status: f.status, body: f.body };
  // Is the slug URL callable? (POST to https://functions.notte.cc/<slug>)
  const slug = out.create.body?.slug;
  if (slug) {
    const t = performance.now();
    const r = await fetch(`https://functions.notte.cc/${slug}`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'x-notte-api-key': KEY, 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://example.com' }) });
    const text = await r.text();
    out.slugCall = { status: r.status, ms: Math.round(performance.now() - t), contentType: r.headers.get('content-type'), body: text.slice(0, 1200) };
  }
} catch (e: any) {
  out.error = String(e?.stack ?? e).slice(0, 600);
} finally {
  if (fid) {
    const d = await api('DELETE', `/functions/${fid}`, undefined, { log });
    out.delete = { status: d.status, body: d.body ?? d.text.slice(0, 300) };
    out.functionsAfter = (await api('GET', '/functions')).body?.items?.map((x: any) => x.function_id);
  }
  save('09-function.json', out);
  print('function', out);
}
