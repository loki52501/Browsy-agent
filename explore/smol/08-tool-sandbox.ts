// 8. Tool sandbox end to end: one host allowed, a JSON-in JSON-out tool, cold (machine per run) vs warm (reused).
import { call, create, destroy, preflight, show } from "./lib.ts";

const LOG = "08-tool-sandbox";
await preflight(LOG);

// The "tool": reads {url} on stdin, fetches it, prints {ok, status, title}.
const TOOL = `let s='';process.stdin.on('data',d=>s+=d).on('end',async()=>{
  const {url}=JSON.parse(s);
  try{const r=await fetch(url);const h=await r.text();const m=h.match(/<title>([^<]*)<\\/title>/i);
  console.log(JSON.stringify({ok:true,status:r.status,title:m?m[1].trim():null}));}
  catch(e){console.log(JSON.stringify({ok:false,error:String(e.cause?.code??e.message)}));process.exitCode=1}});`;

async function runTool(id: string, input: unknown) {
  const up = await call("PUT", `/v1/machines/${id}/files/workspace/tool.mjs`, { body: TOOL, log: LOG });
  const ex = await call("POST", `/v1/machines/${id}/exec?output=text`, { json: { command: ["node", "/workspace/tool.mjs"], stdin: JSON.stringify(input), timeoutSeconds: 30 }, log: LOG });
  let out: unknown = null;
  try { out = JSON.parse(ex.body?.stdout ?? ""); } catch {}
  return { uploadMs: up.ms, uploadStatus: up.status, execMs: ex.ms, exitCode: ex.body?.exitCode, out, stderr: ex.body?.stderr?.slice(0, 200) };
}

const NET = { mode: "allowCidrs", hosts: ["example.com"] };
const cold: any[] = [];
for (let i = 0; i < 3; i++) {
  const t0 = performance.now();
  const c = await create({ source: { type: "image", reference: "node:22-alpine" }, network: NET, ephemeral: true, start: true, waitReady: true }, LOG);
  const r = await runTool(c.m.id, { url: "https://example.com" });
  const d = await destroy(c.m.id, LOG);
  cold.push({ totalMs: Math.round(performance.now() - t0), createReadyMs: c.ms, ...r, deleteMs: d.ms, costMicros: d.usage?.cost?.totalMicros });
}
console.log("cold, one machine per run:"); show(cold);

const w = await create({ source: { type: "image", reference: "node:22-alpine" }, network: NET, autoStopSeconds: 120, start: true, waitReady: true }, LOG);
const warm: any[] = [];
try {
  for (let i = 0; i < 5; i++) { const t0 = performance.now(); const r = await runTool(w.m.id, { url: "https://example.com" }); warm.push({ totalMs: Math.round(performance.now() - t0), ...r }); }
  const denied = await runTool(w.m.id, { url: "https://www.google.com" });
  console.log("tool against a host not on the list:"); show(denied);
} finally {
  const d = await destroy(w.m.id, LOG);
  console.log("warm machine cost", JSON.stringify(d.usage?.cost));
}
console.log("warm, one machine reused:"); show(warm);
