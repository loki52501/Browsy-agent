// Every session created today, mine (tagged or known) or not, with its bytes, to explain the proxy spend.
import { api, print } from './lib.ts';
const rows: any[] = [];
for (let page = 1; page <= 3; page++) {
  const r = await api('GET', `/sessions?only_active=false&page_size=100&page=${page}`);
  for (const s of r.body?.items ?? []) if (s.created_at >= '2026-12-21') rows.push({ id: s.session_id.slice(0, 8), created: s.created_at.slice(11, 19), status: s.status, proxies: s.proxies, bytes: s.network_request_bytes + s.network_response_bytes, dur: s.duration, idle: s.idle_timeout_minutes, tags: s.tags ?? null, sys: s.system_hidden });
  if (!r.body?.has_next) break;
}
print(`sessions today: ${rows.length}`, rows);
const logs = await api('GET', '/usage/logs?page_size=100');
const byEndpoint: Record<string, number> = {};
for (const l of logs.body?.items ?? []) if (l.created_at >= '2026-12-21') byEndpoint[l.endpoint] = (byEndpoint[l.endpoint] ?? 0) + 1;
print('usage log endpoints today (last 100 entries)', byEndpoint);
