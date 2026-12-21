// Delete every machine and credential these probes made (label owner=browsy-explore, names browsy-explore-*), then list what remains.
import { call, destroy, preflight, show } from "./lib.ts";

const LOG = "99-cleanup";
const mine = await preflight(LOG);
for (const m of mine?.machines ?? []) { const d = await destroy(m.id, LOG); console.log("deleted", m.id, d.del); }
const creds = await call("GET", "/v1/credentials", { log: LOG });
for (const c of (Array.isArray(creds.body) ? creds.body : creds.body?.credentials ?? [])) {
  if (String(c.name).startsWith("browsy-explore")) console.log("delete credential", c.name, (await call("DELETE", `/v1/credentials/${c.name}`, { log: LOG })).status);
}
const all = await call("GET", "/v1/machines", { log: LOG });
console.log("machines left in account:"); show((all.body?.machines ?? []).map((m: any) => ({ id: m.id, name: m.name, state: m.state, labels: m.labels })));
