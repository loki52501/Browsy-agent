// 7. Limits and cost: plan, ceilings, period usage. Read only.
import { call, preflight, show } from "./lib.ts";

const LOG = "07-limits";
await preflight(LOG);
for (const p of ["/v1/me", "/v1/account", "/v1/account/plans", "/v1/usage", "/v1/capacity", "/v1/pricing"]) {
  const r = await call("GET", p, { log: LOG });
  show(r.body);
}
