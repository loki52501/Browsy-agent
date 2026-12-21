// 2. Running code: stdin, exit codes, stderr, /code, timeouts, output caps, SSE streaming, resumable execs.
import { call, create, destroy, exec, ONE_HOST, preflight, shape, show, BASE } from "./lib.ts";

const LOG = "02-run-code";
await preflight(LOG);
const { m } = await create({ source: { type: "image", reference: "node:22-alpine" }, network: ONE_HOST, start: true, waitReady: true }, LOG);
const id = m.id;
try {
  const cases: [string, Record<string, unknown>][] = [
    ["stdin json", { command: ["node", "-e", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.stringify({got:JSON.parse(s)})))"], stdin: JSON.stringify({ a: 1 }) }],
    ["exit 3 + stderr", { command: "echo out; echo err >&2; exit 3" }],
    ["env + cwd", { command: "echo $FOO; pwd", env: { FOO: "bar" }, cwd: "/tmp" }],
    ["timeout 2s on sleep 10", { command: "sleep 10", timeoutSeconds: 2 }],
    ["2 MiB stdout", { command: "head -c 2097152 /dev/zero | tr '\\0' 'a'" }],
    ["background", { command: "sleep 30", background: true }],
  ];
  for (const [name, body] of cases) {
    const r = await exec(id, body, LOG);
    const b = r.body ?? {};
    console.log(`-- ${name}: status ${r.status} ${r.ms}ms exit=${b.exitCode} stdoutLen=${b.stdout?.length} truncated=${b.stdoutTruncated} stderr=${JSON.stringify(b.stderr?.slice(0, 200))} stdout=${JSON.stringify(b.stdout?.slice(0, 120))}`);
    if (r.status !== 200) show(r.body);
    if (name === "background") show(b);
  }
  // default output (both families) once, to see the b64 fields
  const both = await call("POST", `/v1/machines/${id}/exec`, { json: { command: "printf hi" }, log: LOG });
  show(both.body);

  for (const [language, code] of [["javascript", "console.log(JSON.stringify({v:process.version}))"], ["python", "print('py')"], ["sh", "echo sh"]]) {
    const r = await call("POST", `/v1/machines/${id}/code`, { json: { language, code }, log: LOG });
    console.log(`-- /code ${language}: ${r.status} ${r.ms}ms`, JSON.stringify(r.body).slice(0, 300));
  }

  // SSE stream: print raw frames
  const t = performance.now();
  const sse = await fetch(`${BASE}/v1/machines/${id}/exec/stream`, { method: "POST", headers: { authorization: `Bearer ${process.env.SMOLMACHINES_API_KEY}`, "content-type": "application/json" }, body: JSON.stringify({ command: "for i in 1 2 3; do echo line$i; echo e$i >&2; sleep 1; done; exit 5" }) });
  console.log("-- exec/stream", sse.status, sse.headers.get("content-type"));
  const reader = sse.body!.getReader(); const dec = new TextDecoder(); let raw = "";
  for (;;) { const { done, value } = await reader.read(); if (done) break; const chunk = dec.decode(value); raw += chunk; console.log(`+${Math.round(performance.now() - t)}ms`, JSON.stringify(chunk)); }

  // resumable exec with an idempotency id
  const execId = `browsy-${Date.now()}`;
  const s1 = await call("POST", `/v1/machines/${id}/execs`, { json: { execId, command: "echo start; sleep 3; echo done", waitSeconds: 1 }, log: LOG });
  console.log("-- execs start", s1.status); show(shape(s1.body)); show(s1.body);
  const s2 = await call("POST", `/v1/machines/${id}/execs`, { json: { execId, command: "echo start; sleep 3; echo done", waitSeconds: 1 }, log: LOG });
  console.log("-- execs same id again", s2.status, s2.body?.state);
  const rd = await call("GET", `/v1/machines/${id}/execs/${execId}?after=${s1.body?.next ?? 0}&wait=10`, { log: LOG });
  console.log("-- execs read", rd.status); show(rd.body);
  await call("DELETE", `/v1/machines/${id}/execs/${execId}`, { log: LOG });

  const ev = await call("GET", `/v1/machines/${id}/events`, { log: LOG });
  console.log("-- events"); show(Array.isArray(ev.body) ? ev.body.slice(0, 5) : ev.body);
  const mt = await call("GET", `/v1/machines/${id}/metrics`, { log: LOG });
  console.log("-- metrics"); show(mt.body);
} finally {
  await destroy(id, LOG);
}
