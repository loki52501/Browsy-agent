// List sessions (active and recent) to confirm nothing of ours is running.
import { api, print } from './lib.ts';
const active = await api('GET', '/sessions?only_active=true&page_size=50');
print('active', active.body?.items?.map((s: any) => ({ id: s.session_id, status: s.status, created: s.created_at, tags: s.tags })));
const all = await api('GET', '/sessions?only_active=false&page_size=20');
print('recent', all.body?.items?.map((s: any) => ({ id: s.session_id, status: s.status, close: s.close_reason, created: s.created_at, dur: s.duration, proxies: s.proxies, req: s.network_request_bytes, res: s.network_response_bytes, idle: s.idle_timeout_minutes })));
