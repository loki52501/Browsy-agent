// Notte's hosted MCP server: initialize and tools/list with the API key (read-only, no tool is called).
import { KEY, maskString, save } from './lib.ts';
const URL_ = 'https://api.notte.cc/mcp';
let sid: string | null = null;
const rpc = async (method: string, params: unknown, id?: number) => {
  const t0 = performance.now();
  const r = await fetch(URL_, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(sid ? { 'mcp-session-id': sid } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(id !== undefined ? { id } : {}) }),
  });
  sid = r.headers.get('mcp-session-id') ?? sid;
  const text = await r.text();
  const json = text.startsWith('{') ? JSON.parse(text) : JSON.parse(text.split('\n').find((l) => l.startsWith('data: '))?.slice(6) ?? 'null');
  return { status: r.status, ms: Math.round(performance.now() - t0), type: r.headers.get('content-type'), json, raw: json ? undefined : text.slice(0, 400) };
};
const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'explore-probe', version: '0' } }, 1);
await rpc('notifications/initialized', {});
const tools = await rpc('tools/list', {}, 2);
const list = (tools.json?.result?.tools ?? []).map((t: any) => ({ name: t.name, desc: (t.description ?? '').replace(/\s+/g, ' ').slice(0, 140), params: Object.keys(t.inputSchema?.properties ?? {}) }));
const out = { init: { status: init.status, ms: init.ms, type: init.type, server: init.json?.result?.serverInfo, caps: init.json?.result?.capabilities, raw: init.raw }, toolsStatus: tools.status, toolCount: list.length, tools: list };
save('09b-mcp.json', out);
console.log(maskString(JSON.stringify(out, null, 1)).slice(0, 9000));
