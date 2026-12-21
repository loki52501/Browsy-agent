// Re-reads the in-flight probe trace a while later: did the children's session and user survive the root's batch?
import { readFileSync } from 'node:fs';
import { call } from './lib.ts';
const j = JSON.parse(readFileSync('F:/browsy_agent_1/explore/traceroot/out/inflight-final.json', 'utf8'));
const g = await call('GET', `/traces/${j.trace_id}`);
const b = g.body as any;
console.log('trace', b.name, 'session', b.session_id, 'user', b.user_id, 'metadata', b.metadata);
const s = await call('GET', `/sessions/${encodeURIComponent('tg-chat-fake-2002:thread-33')}`);
console.log('session thread-33:', s.status, JSON.stringify(s.body).slice(0, 300));
