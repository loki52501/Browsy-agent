// 4. Network: default mode, allow list proof, arbitrary HTTPS + wss from the machine, inbound ports.
import { call, create, destroy, exec, preflight, show } from "./lib.ts";

const LOG = "04-network";
await preflight(LOG);

// What does a create with no network block record?
const d = await create({ source: { type: "image", reference: "alpine" } }, LOG);
console.log("default network on create:", JSON.stringify(d.m.network));
await destroy(d.m.id, LOG);

// Allow list: example.com, api.notte.cc and a public websocket echo host.
const hosts = ["example.com", "api.notte.cc", "ws.postman-echo.com"];
const { m } = await create({ source: { type: "image", reference: "node:22-alpine" }, network: { mode: "allowCidrs", hosts }, ports: [{ port: 8080 }], public: false, start: true, waitReady: true }, LOG);
const id = m.id;
console.log("allow-list machine network:", JSON.stringify(m.network), "url:", m.url);
const probe = (u: string) => `fetch(${JSON.stringify(u)}).then(r=>console.log(${JSON.stringify(u)}, r.status)).catch(e=>console.log(${JSON.stringify(u)}, 'ERR', e.cause?.code ?? e.message))`;
try {
  for (const u of ["https://example.com", "https://www.google.com", "https://api.notte.cc/health", "https://1.1.1.1"]) {
    const r = await exec(id, { command: ["node", "-e", probe(u)], timeoutSeconds: 20 }, LOG);
    console.log(r.body?.stdout?.trim(), r.body?.stderr?.trim());
  }
  const dns = await exec(id, { command: "nslookup example.com 2>&1 | tail -3; nslookup www.google.com 2>&1 | tail -3; cat /etc/resolv.conf" }, LOG);
  console.log("dns:\n" + dns.body?.stdout);
  const ws = `const w=new WebSocket('wss://ws.postman-echo.com/raw');w.onopen=()=>w.send('ping');w.onmessage=e=>{console.log('wss echo:',e.data);process.exit(0)};w.onerror=e=>{console.log('wss ERR',e.message??e.type);process.exit(1)};setTimeout(()=>{console.log('wss timeout');process.exit(2)},10000)`;
  const wr = await exec(id, { command: ["node", "-e", ws], timeoutSeconds: 20 }, LOG);
  console.log(wr.body?.stdout?.trim(), wr.body?.stderr?.trim());

  // Change the allow list live, then confirm the swap took.
  const pn = await call("PUT", `/v1/machines/${id}/network`, { json: { mode: "allowCidrs", hosts: ["www.google.com"] }, log: LOG });
  console.log("PUT network", pn.status, JSON.stringify(pn.body?.network));
  for (const u of ["https://www.google.com", "https://example.com"]) {
    const r = await exec(id, { command: ["node", "-e", probe(u)], timeoutSeconds: 20 }, LOG);
    console.log("after swap:", r.body?.stdout?.trim());
  }
  const toOpen = await call("PUT", `/v1/machines/${id}/network`, { json: { mode: "open" }, log: LOG });
  console.log("allow list -> open while started:", toOpen.status, toOpen.body?.code);

  // Inbound: a server on 8080, reached through the authenticated connect route.
  await exec(id, { command: ["sh", "-c", "nohup node -e \"require('http').createServer((q,s)=>s.end('hi from guest')).listen(8080,'0.0.0.0')\" >/tmp/srv.log 2>&1 &"] }, LOG);
  await new Promise((r) => setTimeout(r, 1500));
  const g = await call("GET", `/v1/machines/${id}`, { log: LOG });
  console.log("record url:", g.body?.url, "ports:", JSON.stringify(g.body?.ports), "ready:", g.body?.ready);
  const cn = await call("GET", `/v1/machines/${id}/connect/8080`, { log: LOG });
  console.log("connect/8080 with key:", cn.status, cn.text.slice(0, 80));
  if (g.body?.url) {
    const anon = await fetch(g.body.url).then((r) => r.status).catch((e) => String(e));
    console.log("record url without key:", anon);
  }
  const pl = await call("POST", `/v1/machines/${id}/port-links`, { log: LOG });
  console.log("port-links:", pl.status, JSON.stringify(pl.body).replace(/p\d+-[A-Za-z0-9]+/g, "p<port>-<token>").slice(0, 400));
  const link = pl.body?.links?.[0]?.url ?? pl.body?.[0]?.url;
  if (link) console.log("port link without key:", await fetch(link).then(async (r) => `${r.status} ${(await r.text()).slice(0, 40)}`).catch((e) => String(e)));
  await call("DELETE", `/v1/machines/${id}/port-links`, { log: LOG });
} finally {
  await destroy(id, LOG);
}
