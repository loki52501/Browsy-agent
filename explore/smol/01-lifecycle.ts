// 1. Lifecycle: create, start, status, exec, stop, delete. 3 runs, timed. Then which runtimes each image has.
import { call, create, destroy, exec, ONE_HOST, preflight, shape, show } from "./lib.ts";

const LOG = "01-lifecycle";
await preflight(LOG);

const runs: any[] = [];
for (let i = 0; i < 3; i++) {
  const t0 = performance.now();
  const c = await create({ name: `browsy-explore-life-${Date.now()}`, source: { type: "image", reference: "alpine" }, network: { mode: "blocked" } }, LOG);
  if (i === 0) { console.log("create shape:"); show(shape(c.m)); show(c.m); }
  const s = await call("POST", `/v1/machines/${c.m.id}/start?waitReady=true`, { log: LOG });
  if (i === 0) { console.log("start shape:"); show(shape(s.body)); }
  const ready = Math.round(performance.now() - t0);
  const g = await call("GET", `/v1/machines/${c.m.id}`, { log: LOG });
  if (i === 0) show(g.body);
  const ex: number[] = [];
  for (let j = 0; j < 3; j++) ex.push((await exec(c.m.id, { command: ["true"] }, LOG)).ms);
  const e = await exec(c.m.id, { command: "uname -a; cat /etc/os-release | head -2; nproc; free -m | head -2; df -h / | tail -1" }, LOG);
  if (i === 0) { console.log("exec shape:"); show(shape(e.body)); show(e.body); }
  const st = await call("POST", `/v1/machines/${c.m.id}/stop`, { log: LOG });
  if (i === 0) { console.log("stop:"); show({ status: st.status, state: st.body?.state }); }
  const d = await destroy(c.m.id, LOG);
  if (i === 0) { console.log("delete includeUsage:"); show(d.usage); }
  runs.push({ createMs: c.ms, startWaitReadyMs: s.ms, createToReadyMs: ready, execTrueMs: ex, stopMs: st.ms, deleteMs: d.ms, costMicros: d.usage?.cost?.totalMicros });
}
console.log("timings:"); show(runs);

// create with start+waitReady in one call
const t1 = performance.now();
const one = await create({ name: `browsy-explore-one-${Date.now()}`, source: { type: "image", reference: "alpine" }, network: { mode: "blocked" }, start: true, waitReady: true }, LOG);
console.log("create(start,waitReady) ms", Math.round(performance.now() - t1), "state", one.m.state, "ready", one.m.ready);
await destroy(one.m.id, LOG);

// what runtimes the common images carry. Network open only so the image can be pulled; nothing else runs.
for (const ref of ["alpine", "node:22-alpine", "python:3.12-alpine", "library/alpine:latest"]) {
  const t = performance.now();
  const type = ref.startsWith("library/") ? "smolmachine" : "image";
  let m;
  try { m = (await create({ source: { type, reference: ref }, network: ONE_HOST, start: true, waitReady: true }, LOG)).m; }
  catch (err) { console.log(ref, "create failed:", String(err)); continue; }
  const e = await exec(m.id, { command: "for b in node python3 python sh bash curl wget git; do printf '%s=' $b; command -v $b || echo none; done; node -v 2>/dev/null; python3 -V 2>/dev/null" }, LOG);
  console.log(`${type}:${ref} ready in ${Math.round(performance.now() - t)}ms\n${e.body?.stdout}`);
  await destroy(m.id, LOG);
}
