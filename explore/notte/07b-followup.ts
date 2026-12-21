// Replay readiness delay after stop, and the content shape of one network-log batch.
import { api, print, save, shape, sleep } from './lib.ts';
const id = process.argv[2]!;
const out: any = {};
const t0 = Date.now();
for (let i = 0; i < 12; i++) {
  const r = await api('GET', `/sessions/${id}/replay`);
  if (r.status === 200) { out.replay = { secondsAfterProbe: Math.round((Date.now() - t0) / 1000), shape: shape(r.body), video_duration_ms: r.body.video_duration_ms, expires_at: r.body.expires_at, playlist_len: r.body.playlist_content?.length, mouse_chunks: r.body.mouse_chunk_urls?.length }; break; }
  out.replay = { lastStatus: r.status, replay_status: r.body?.replay_status };
  await sleep(5000);
}
const net = await api('GET', `/sessions/${id}/network/logs?limit=1`);
const url = net.body?.batches?.[0]?.download_url;
if (url) {
  const b = await (await fetch(url)).json();
  out.batchShape = shape(b);
  const first = Array.isArray(b) ? b[0] : (b.entries ?? b.requests ?? b.events ?? b)?.[0] ?? b;
  out.firstEntry = JSON.stringify(first).slice(0, 1500);
  out.expiresIn = net.body.batches[0].download_url_expires_in_seconds;
}
for (const old of ['834b6b84-9db5-4da2-a933-f563e322ea70', 'b6a2bc88-3a45-4637-a834-495559b673ba', 'd61a9480-7463-44c4-a11e-28f32311224f']) {
  const n = await api('GET', `/sessions/${old}/network/logs?limit=1`);
  out[`net_${old.slice(0, 8)}`] = n.body?.total_batch_count;
}
save('07b-followup.json', out);
print('followup', out);
