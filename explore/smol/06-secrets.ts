// 6. Secrets: env at create (redacted on read, plain in guest) and a stored credential the guest never holds.
// The credential value is a dummy string, not a real secret; it is deleted at the end.
import { call, create, destroy, exec, preflight, show } from "./lib.ts";

const LOG = "06-secrets";
await preflight(LOG);
const CRED = "browsy-explore-dummy";
const DUMMY = "dummy-value-not-a-secret-12345";

const c = await call("PUT", `/v1/credentials/${CRED}`, { json: { envVar: "DUMMY_TOKEN", hosts: ["httpbin.org"], value: DUMMY }, log: LOG });
console.log("PUT credential", c.status); show(c.body);
const list = await call("GET", "/v1/credentials", { log: LOG });
console.log("credentials list"); show(list.body);

const { m } = await create({
  source: { type: "image", reference: "node:22-alpine" },
  env: { PLAIN_ENV: "visible-in-guest" },
  credentials: [CRED],
  network: { mode: "allowCidrs", hosts: ["httpbin.org", "example.com"] },
  start: true, waitReady: true,
}, LOG);
const id = m.id;
try {
  console.log("env on the record:", JSON.stringify(m.env), "credentials field:", JSON.stringify(m.credentials));
  const e = await exec(id, { command: "echo PLAIN_ENV=$PLAIN_ENV; echo DUMMY_TOKEN=$DUMMY_TOKEN; echo SSL_CERT_FILE=$SSL_CERT_FILE NODE_EXTRA_CA_CERTS=$NODE_EXTRA_CA_CERTS" }, LOG);
  console.log(e.body?.stdout);
  const js = "fetch('https://httpbin.org/headers',{headers:{authorization:'Bearer '+process.env.DUMMY_TOKEN}}).then(r=>r.json()).then(j=>console.log('httpbin saw:',j.headers.Authorization)).catch(e=>console.log('ERR',e.cause?.code??e.message))";
  const h = await exec(id, { command: ["node", "-e", js], timeoutSeconds: 20 }, LOG);
  console.log(h.body?.stdout?.trim(), h.body?.stderr?.trim().slice(0, 300));
  const ws = "const w=new WebSocket('wss://httpbin.org/');w.onopen=()=>{console.log('wss to credential host OPEN');process.exit(0)};w.onerror=e=>{console.log('wss to credential host ERR',e.message??e.type);process.exit(1)};setTimeout(()=>process.exit(2),8000)";
  const w = await exec(id, { command: ["node", "-e", ws], timeoutSeconds: 15 }, LOG);
  console.log(w.body?.stdout?.trim(), "exit", w.body?.exitCode);
  const pe = await call("PUT", `/v1/machines/${id}/env`, { json: { env: { PLAIN_ENV: "changed" } }, log: LOG });
  console.log("PUT env", pe.status, JSON.stringify(pe.body?.env));
  const e2 = await exec(id, { command: "echo PLAIN_ENV=$PLAIN_ENV" }, LOG);
  console.log("after PUT env:", e2.body?.stdout?.trim());
} finally {
  await destroy(id, LOG);
  const del = await call("DELETE", `/v1/credentials/${CRED}`, { log: LOG });
  console.log("delete credential", del.status);
}
