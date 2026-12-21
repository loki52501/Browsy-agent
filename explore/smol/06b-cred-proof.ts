// Prove substitution without an echo: httpbin /basic-auth/u/p answers 200 only if the real value arrived.
// Dummy values only. Two styles: envVar placeholder, and setHeader (guest sends nothing).
import { call, create, destroy, exec, preflight } from "./lib.ts";

const LOG = "06b-cred-proof";
await preflight(LOG);
const basic = Buffer.from("browsy:dummypass").toString("base64");
const A = "browsy-explore-dummy-env", B = "browsy-explore-dummy-hdr";
console.log("PUT env-style", (await call("PUT", `/v1/credentials/${A}`, { json: { envVar: "DUMMY_BASIC", hosts: ["httpbin.org"], value: basic }, log: LOG })).status);
console.log("PUT header-style", (await call("PUT", `/v1/credentials/${B}`, { json: { hosts: ["postman-echo.com"], value: `Basic ${Buffer.from("postman:password").toString("base64")}`, setHeader: "authorization" }, log: LOG })).status);
const url = "https://httpbin.org/basic-auth/browsy/dummypass";
const js = (u: string, h: string) => `fetch(${JSON.stringify(u)},{headers:${h}}).then(async r=>console.log(${JSON.stringify(u)}, r.status, (await r.text()).slice(0,80).replace(/\\s+/g,' '))).catch(e=>console.log('ERR',e.cause?.code??e.message))`;
const { m } = await create({ source: { type: "image", reference: "node:22-alpine" }, credentials: [A, B], network: { mode: "allowCidrs", hosts: ["httpbin.org", "postman-echo.com"] }, start: true, waitReady: true }, LOG);
try {
  for (const [label, code] of [
    ["placeholder in header", js(url, "{authorization:'Basic '+process.env.DUMMY_BASIC}")],
    ["wrong literal in header (control)", js(url, "{authorization:'Basic '+Buffer.from('browsy:wrong').toString('base64')}")],
    ["setHeader host, guest sends none", js("https://postman-echo.com/basic-auth", "{}")],
  ]) {
    const r = await exec(m.id, { command: ["node", "-e", code], timeoutSeconds: 20 }, LOG);
    console.log(`${label}:`, (r.body?.stdout ?? "").trim(), (r.body?.stderr ?? "").trim().slice(0, 200));
  }
} finally {
  await destroy(m.id, LOG);
  for (const n of [A, B]) console.log("delete", n, (await call("DELETE", `/v1/credentials/${n}`, { log: LOG })).status);
}
