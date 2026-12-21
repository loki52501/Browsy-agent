// Read-only: who am I, what plan, what limits, what exists already.
import { call, show, shape } from "./lib.ts";

for (const p of ["/v1/me", "/v1/account", "/v1/account/plans", "/v1/machines", "/v1/pricing", "/v1/usage", "/v1/credentials", "/v1/capacity", "/v1/checkpoints", "/v1/projects", "/v1/cache-disks", "/v1/status/machines", "/v1/apikeys"]) {
  const r = await call("GET", p, { log: "00-account" });
  show(r.status < 300 ? r.body : { error: r.body });
}
