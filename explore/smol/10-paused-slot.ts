// 10. Does a paused machine hold the account's one running-machine slot? A is created and paused,
// then B is created and started. Also: create accepts idleAction "pause" with autoStopSeconds, and
// a paused machine with idleAction pause is resumed by exec or not.
import { call, create, destroy, ONE_HOST, preflight, show, SMALL, waitState } from "./lib.ts";

const LOG = "10-paused-slot";
await preflight(LOG);
const made: string[] = [];
const checkpoints = new Set<string>();
try {
  const a = await create({ source: { type: "image", reference: "alpine" }, network: ONE_HOST, start: true, waitReady: true, idleAction: "pause", autoStopSeconds: 120 }, LOG);
  made.push(a.m.id);
  console.log("A idleAction", a.m.idleAction, "autoStopSeconds", a.m.autoStopSeconds, "state", a.m.state);
  const p = await call("POST", `/v1/machines/${a.m.id}/pause`, { log: LOG });
  console.log("pause A", p.status, p.body?.state ?? p.body?.code);
  const settled = await waitState(a.m.id, (x) => x.state !== "pausing", 180_000, LOG);
  console.log("A settled", settled.m.state);
  const acct = await call("GET", "/v1/capacity", { log: LOG });
  console.log("capacity with A paused"); show(acct.body);

  const b = await call("POST", "/v1/machines", { json: { name: "browsy-probe-b", source: { type: "image", reference: "alpine" }, network: ONE_HOST, resources: SMALL, start: true, waitReady: true, ttlSeconds: 900, labels: { owner: "browsy-explore" } }, log: LOG });
  console.log("create+start B while A paused:", b.status, b.body?.state ?? "", b.body?.code ?? "", String(b.body?.message ?? "").slice(0, 200));
  if (b.body?.id) made.push(b.body.id);

  const ex = await call("POST", `/v1/machines/${a.m.id}/exec?output=text`, { json: { command: "echo hi" }, log: LOG });
  console.log("exec on paused A (B running?):", ex.status, ex.body?.code ?? "", String(ex.body?.message ?? ex.body?.stdout ?? "").slice(0, 160));
  const r = await call("POST", `/v1/machines/${a.m.id}/resume`, { log: LOG });
  console.log("resume A while B exists:", r.status, r.body?.state ?? "", r.body?.code ?? "", String(r.body?.message ?? "").slice(0, 200));
} finally {
  for (const id of made) {
    const cps = await call("GET", `/v1/machines/${id}/checkpoints`, { log: LOG, quiet: true });
    for (const c of cps.body?.checkpoints ?? cps.body ?? []) if (c?.id) checkpoints.add(c.id);
    const d = await destroy(id, LOG);
    console.log("deleted", id.slice(0, 12), d.del);
  }
  for (const c of checkpoints) {
    // A checkpoint still being captured refuses deletion with 409; wait for it.
    let status = 0;
    for (let n = 0; n < 30; n++) {
      status = (await call("DELETE", `/v1/checkpoints/${c}`, { log: LOG, quiet: true })).status;
      if (status !== 409) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    console.log("delete checkpoint", status);
  }
  const left = await call("GET", "/v1/machines", { log: LOG, quiet: true });
  console.log("machines left:", Array.isArray(left.body) ? left.body.length : JSON.stringify(left.body).slice(0, 100));
}
