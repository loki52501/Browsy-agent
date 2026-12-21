// What survives a session: replay, steps, network logs, files (upload + download), cookies. Stop with ?wait.
import { api, BASE, KEY, print, save, shape, sleep } from './lib.ts';

const log = '07-artifacts';
const out: any = {};
const SITE = 'https://the-internet.herokuapp.com';
const s = await api('POST', '/sessions/start', { proxies: false, idle_timeout_minutes: 3, max_duration_minutes: 6, tags: { probe: 'browsy-explore' } }, { log });
const id = s.body.session_id;
out.session = id;
const exec = (a: any) => api('POST', `/sessions/${id}/page/execute`, a, { log });
try {
  // Upload a small file into the session's storage.
  const form = new FormData();
  form.append('file', new Blob(['browsy explore probe\n'], { type: 'text/plain' }), 'probe.txt');
  const t0 = performance.now();
  const up = await fetch(`${BASE}/sessions/${id}/files`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: form });
  out.upload = { status: up.status, ms: Math.round(performance.now() - t0), body: await up.text().then((t) => { try { return JSON.parse(t); } catch { return t.slice(0, 300); } }) };

  // Download a public test file through the browser.
  await exec({ type: 'goto', url: `${SITE}/download` });
  const links = await exec({ type: 'evaluate_js', code: `JSON.stringify([...document.querySelectorAll('#content a')].slice(0,40).map(a=>a.textContent.trim()))` });
  const names: string[] = JSON.parse(links.body?.data?.markdown ?? '[]');
  const pick = names.find((n) => /\.txt$/i.test(n)) ?? names.find((n) => /\.(json|csv)$/i.test(n)) ?? names[0];
  out.downloadPick = pick;
  const dl = await exec({ type: 'download_file', selector: `#content a:text-is("${pick}")` });
  out.downloadAction = { success: dl.body?.success, message: dl.body?.message?.slice(0, 300), exception: dl.body?.exception?.slice?.(0, 300) };

  const files = await api('GET', `/sessions/${id}/files`, undefined, { log });
  out.filesWhileRunning = files.body;

  const ck = await api('GET', `/sessions/${id}/cookies`, undefined, { log });
  out.cookiesWhileRunning = { status: ck.status, count: ck.body?.cookies?.length };
} catch (e: any) {
  out.error = String(e?.stack ?? e).slice(0, 600);
} finally {
  const t0 = performance.now();
  const st = await api('DELETE', `/sessions/${id}/stop?wait=true`, undefined, { log });
  out.stopWait = { status: st.status, ms: Math.round(performance.now() - t0), close_reason: st.body?.close_reason, steps: st.body?.steps?.length };
}

// After the stop.
const replay = await api('GET', `/sessions/${id}/replay`, undefined, { log });
out.replay = { status: replay.status, ms: replay.ms, shape: shape(replay.body), body: replay.body ?? replay.text.slice(0, 300) };
if (replay.body?.mp4_url) {
  const head = await fetch(replay.body.mp4_url, { method: 'HEAD' });
  out.replayMp4 = { status: head.status, type: head.headers.get('content-type'), bytes: head.headers.get('content-length'), authNeeded: 'presigned URL, no auth header sent' };
}
const net = await api('GET', `/sessions/${id}/network/logs?limit=5`, undefined, { log });
out.networkLogs = { status: net.status, shape: shape(net.body), firstBatch: JSON.stringify(net.body?.batches?.[0] ?? null).slice(0, 1200) };
const files = await api('GET', `/sessions/${id}/files`, undefined, { log });
out.filesAfterStop = files.body;
const f0 = files.body?.files?.find((f: any) => f.source === 'session_download') ?? files.body?.files?.[0];
if (f0) {
  const fid = f0.file_id ?? f0.id ?? f0.name;
  const g = await api('GET', `/sessions/${id}/files/${encodeURIComponent(fid)}`, undefined, { log });
  out.fileGet = { status: g.status, shape: shape(g.body), body: g.body ?? g.text.slice(0, 200) };
}
const ck = await api('GET', `/sessions/${id}/cookies`, undefined, { log });
out.cookiesAfterStop = { status: ck.status, body: ck.body?.cookies ? `${ck.body.cookies.length} cookies` : ck.body ?? ck.text.slice(0, 200) };
const steps = await api('GET', `/sessions/${id}/steps`, undefined, { log });
out.stepsAfterStop = { status: steps.status, count: steps.body?.steps?.length, types: [...new Set((steps.body?.steps ?? []).map((x: any) => x.type))] };
const code = await api('GET', `/sessions/${id}/workflow/code?as_workflow=false`, undefined, { log });
out.sessionCode = { status: code.status, body: code.body ?? code.text.slice(0, 1500) };

// Older sessions from this run: are their artifacts still there?
for (const old of ['28d6e053-a210-47b4-b370-58f74172df90', '834b6b84-9db5-4da2-a933-f563e322ea70', '9feb07b7-202f-4822-9fa2-791ee3249ff9']) {
  const r = await api('GET', `/sessions/${old}/replay`, undefined, { log });
  const n = await api('GET', `/sessions/${old}/network/logs?limit=1`, undefined, { log });
  out[`old_${old.slice(0, 8)}`] = { replay: r.status, mp4: !!r.body?.mp4_url, expires_at: r.body?.expires_at, video_duration_ms: r.body?.video_duration_ms, net: n.status, batches: n.body?.total_batch_count, err: r.status !== 200 ? (r.body?.detail ?? r.text.slice(0, 200)) : undefined };
}
save('07-artifacts.json', out);
print('artifacts', out);
