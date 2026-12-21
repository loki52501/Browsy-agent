// 3. Files: upload, download, missing file, a 5 MiB upload, persistence of /workspace vs /tmp across stop/start.
import { call, create, destroy, exec, ONE_HOST, preflight, show } from "./lib.ts";

const LOG = "03-files";
await preflight(LOG);
const { m } = await create({ source: { type: "image", reference: "alpine" }, network: ONE_HOST, start: true, waitReady: true }, LOG);
const id = m.id;
try {
  const put = await call("PUT", `/v1/machines/${id}/files/workspace/tool/in.json?mode=0644`, { body: JSON.stringify({ hello: "world" }), headers: { "content-type": "application/octet-stream" }, log: LOG });
  console.log("put", put.status, put.text);
  const get = await call("GET", `/v1/machines/${id}/files/workspace/tool/in.json`, { log: LOG });
  console.log("get", get.status, get.headers, get.text);
  const miss = await call("GET", `/v1/machines/${id}/files/workspace/nope.txt`, { log: LOG });
  console.log("missing", miss.status); show(miss.body);
  const big = new Uint8Array(5 * 1024 * 1024).fill(97);
  const pb = await call("PUT", `/v1/machines/${id}/files/workspace/big.bin`, { body: big, log: LOG });
  console.log("put 5MiB", pb.status, pb.ms, "ms");
  const gb = await call("GET", `/v1/machines/${id}/files/workspace/big.bin`, { log: LOG });
  console.log("get 5MiB", gb.status, gb.ms, "ms", gb.text.length, "chars");
  const denied = await call("PUT", `/v1/machines/${id}/files/etc/resolv.conf`, { body: "x", log: LOG });
  console.log("put resolv.conf", denied.status, denied.body?.code);
  await call("PUT", `/v1/machines/${id}/files/tmp/scratch.txt`, { body: "tmp", log: LOG });

  const st = await call("POST", `/v1/machines/${id}/stop`, { log: LOG });
  console.log("stop", st.status, st.ms, "ms");
  const g = await call("GET", `/v1/machines/${id}`, { log: LOG });
  console.log("after stop: state", g.body?.state, "recovery", JSON.stringify(g.body?.recovery), "recoveryError", g.body?.recoveryError);
  const t = performance.now();
  const ls = await exec(id, { command: "ls -la /workspace /workspace/tool /tmp; cat /tmp/scratch.txt 2>&1" }, LOG);
  console.log(`exec after stop (auto-start) ${Math.round(performance.now() - t)}ms\n${ls.body?.stdout}${ls.body?.stderr}`);

  const cps = await call("GET", `/v1/machines/${id}/checkpoints`, { log: LOG });
  console.log("checkpoints", cps.status); show(cps.body);
  const snap = await call("POST", `/v1/machines/${id}/snapshot`, { log: LOG });
  console.log("snapshot", snap.status, snap.body?.code);
} finally {
  await destroy(id, LOG);
}
