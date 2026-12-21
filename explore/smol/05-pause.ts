// 5. Pause and resume: does a running process and /tmp survive, how long each side takes, what the pause holds.
import { call, create, destroy, exec, ONE_HOST, preflight, show, sleep, waitState } from "./lib.ts";

const LOG = "05-pause";
await preflight(LOG);
const { m } = await create({ source: { type: "image", reference: "alpine" }, network: ONE_HOST, start: true, waitReady: true }, LOG);
const id = m.id;
try {
  await exec(id, { command: ["sh", "-c", "echo mem-state > /tmp/marker; nohup sh -c 'i=0; while true; do i=$((i+1)); echo $i > /workspace/counter; sleep 1; done' >/dev/null 2>&1 &"] }, LOG);
  await sleep(3000);
  const before = await exec(id, { command: "cat /workspace/counter; pgrep -f 'while true' | head -1" }, LOG);
  console.log("before pause:", JSON.stringify(before.body?.stdout));

  const p = await call("POST", `/v1/machines/${id}/pause`, { log: LOG });
  console.log("pause", p.status, p.ms, "ms, state", p.body?.state, p.body?.code ?? "");
  const settled = await waitState(id, (x) => x.state !== "pausing", 180_000, LOG);
  console.log("settled state", settled.m.state, "after", settled.ms, "ms more");
  const pi = await call("GET", `/v1/machines/${id}/pause`, { log: LOG });
  console.log("pause record"); show(pi.body);
  const ex = await exec(id, { command: "true" }, LOG);
  console.log("exec on paused:", ex.status, ex.body?.code);

  await sleep(5000);
  const r = await call("POST", `/v1/machines/${id}/resume`, { log: LOG });
  console.log("resume", r.status, r.ms, "ms, state", r.body?.state, r.body?.code ?? "");
  const t = performance.now();
  const after = await exec(id, { command: "cat /tmp/marker; cat /workspace/counter; sleep 2; cat /workspace/counter; pgrep -f 'while true' | head -1" }, LOG);
  console.log(`after resume (first exec ${Math.round(performance.now() - t)}ms):`, JSON.stringify(after.body?.stdout));

  const cps = await call("GET", `/v1/machines/${id}/checkpoints`, { log: LOG });
  console.log("machine checkpoints after pause/resume"); show(cps.body);
  const u = await call("GET", `/v1/machines/${id}/usage`, { log: LOG });
  console.log("usage so far"); show(u.body);
} finally {
  const cps = await call("GET", `/v1/machines/${id}/checkpoints`, { log: LOG, quiet: true });
  const d = await destroy(id, LOG);
  console.log("deleted", d.del, "cost", JSON.stringify(d.usage?.cost));
  for (const c of (cps.body?.checkpoints ?? cps.body ?? [])) {
    if (c?.id) { const x = await call("DELETE", `/v1/checkpoints/${c.id}`, { log: LOG }); console.log("delete checkpoint", c.id, x.status); }
  }
}
