// The case Browsy needs: allow list = only a wss echo host and api.notte.cc.
// Machine A binds no credential. Machine B binds a DUMMY credential (not the Notte key) to both hosts.
// Each runs: wss echo, HTTPS api.notte.cc/health and root. Run in sequence: the account allows 1 running machine.
import { call, create, destroy, exec, preflight, show, sleep } from "./lib.ts";

const LOG = "09-wss-cred";
await preflight(LOG);
const HOSTS = ["api.notte.cc", "ws.postman-echo.com"];
const CRED = "browsy-explore-dummy-wss";

const https = (u: string) => `fetch(${JSON.stringify(u)}).then(async r=>console.log('https',${JSON.stringify(u)},r.status,(await r.text()).slice(0,60).replace(/\\s+/g,' '))).catch(e=>console.log('https',${JSON.stringify(u)},'ERR',e.cause?.code??e.message))`;
const wss = `const t=Date.now();const w=new WebSocket('wss://ws.postman-echo.com/raw');w.onopen=()=>w.send('ping');w.onmessage=e=>{console.log('wss echo OK:',e.data,(Date.now()-t)+'ms');process.exit(0)};w.onerror=e=>{console.log('wss ERR',e.message??e.type);process.exit(1)};w.onclose=e=>{console.log('wss closed',e.code,e.reason);process.exit(1)};setTimeout(()=>{console.log('wss timeout');process.exit(2)},10000)`;

async function trial(label: string, extra: Record<string, unknown>) {
  const t0 = performance.now();
  const { m } = await create({ source: { type: "image", reference: "node:22-alpine" }, network: { mode: "allowCidrs", hosts: HOSTS }, start: true, waitReady: true, ...extra }, LOG);
  console.log(`== ${label}: ready in ${Math.round(performance.now() - t0)}ms`);
  try {
    if (extra.credentials) console.log((await exec(m.id, { command: "echo DUMMY_TOKEN=$DUMMY_TOKEN | cut -c1-40" }, LOG)).body?.stdout?.trim());
    for (const js of [wss, https("https://api.notte.cc/health"), https("https://api.notte.cc/"), https("https://example.com")]) {
      const r = await exec(m.id, { command: ["node", "-e", js], timeoutSeconds: 20 }, LOG);
      console.log(" ", (r.body?.stdout ?? "").trim(), (r.body?.stderr ?? "").trim().slice(0, 200));
    }
  } finally { await destroy(m.id, LOG); }
}

await trial("A: no credential", {});

const c = await call("PUT", `/v1/credentials/${CRED}`, { json: { envVar: "DUMMY_TOKEN", hosts: HOSTS, value: "dummy-value-not-a-secret" }, log: LOG });
console.log("PUT credential", c.status, JSON.stringify(c.body).slice(0, 300));
try { await trial("B: dummy credential bound to both hosts", { credentials: [CRED] }); }
finally { console.log("delete credential", (await call("DELETE", `/v1/credentials/${CRED}`, { log: LOG })).status); }

// Port link reached without the API key.
const { m } = await create({ source: { type: "image", reference: "node:22-alpine" }, network: { mode: "allowCidrs", hosts: ["example.com"] }, ports: [{ port: 8080 }], start: true }, LOG);
try {
  await exec(m.id, { command: ["sh", "-c", "nohup node -e \"require('http').createServer((q,s)=>s.end('hi from guest')).listen(8080,'0.0.0.0')\" >/tmp/srv.log 2>&1 &"] }, LOG);
  await sleep(2000);
  const g = await call("GET", `/v1/machines/${m.id}`, { log: LOG });
  console.log("record url:", g.body?.url, "ready:", g.body?.ready);
  const pl = await call("POST", `/v1/machines/${m.id}/port-links`, { log: LOG });
  const link = pl.body?.urls?.["8080"];
  console.log("port link without key:", link ? await fetch(link).then(async (r) => `${r.status} ${(await r.text()).slice(0, 40)}`).catch((e) => String(e)) : "no link");
  await call("DELETE", `/v1/machines/${m.id}/port-links`, { log: LOG });
  if (link) console.log("after revoke:", await fetch(link).then((r) => r.status).catch((e) => String(e)));
} finally { await destroy(m.id, LOG); }
