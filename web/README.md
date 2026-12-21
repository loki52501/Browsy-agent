# CATScan's screens for Browsy

The Traces list and the Trace screen, ported from CATScan (`app/web` in the owner's Browser_agent
repo). React, Vite and TypeScript, in a package of its own so the project root keeps no runtime
dependencies. The panel serves the build at `/monitor`; the read API stays at `/monitor/api`.

## Build and run

```
cd web && npm install && npm run build
```

writes `web/dist`. The panel reads it per request, so a running service shows the new build on
reload. Without a build, `/monitor` answers 503 with the command above.

To look at a recorded run without the service:

```
node explore/imax/scripted.ts              # prints "Spans are in <run folder>/monitor."
node web/scripts/panel.ts <run folder>     # then open http://127.0.0.1:4317/monitor
```

The viewer only reads. A second argument sets the port.

`npm run dev` runs Vite on port 5174 and proxies `/monitor/api` to `PANEL_URL` (default
`http://127.0.0.1:4317`).

## The data shape

`src/api/types.ts` takes every response shape from `../src/monitor/api.ts` and `model.ts` as types
only. `src/api/parse.ts` checks the JSON against them where it enters the client; a field the
server adds or renames fails `npm run typecheck` here, and an answer in another shape shows as an
error naming the field. `src/lib/domain.ts` mirrors the span kinds, statuses and agent roles with
`satisfies`, so the build fails if they drift.

## What changed from CATScan

| CATScan | Browsy |
| --- | --- |
| `helpers` (count, column, helper spans) | `agents`: the orchestrator, its subordinates, their workers |
| `gateBlocks`, the `gate` filter, the Gate tab | `anomalies`, the `anomaly` filter, the Anomaly tab |
| `approvals`, `handoffs` | `waits` |
| model roles (orchestrator, helper, seek, ...) | agent roles (`orchestrator`, `subordinate`, `worker`) from a task span's `attrs.role` |
| `script` spans, the Scripts column and Code tab | `scripts` is the count of `run_js` code actions, shown as "Code actions" |

The Trace screen adds an Agents table: one row per agent, top down, with its own time by layer,
turns, model calls, actions, tokens and cost. A span's input and result share one tab.

Not ported: Overview, Models, Tools, Scripts, Channels, Store, System, Security, Settings, the
console and the mock data.

## Tests

`test/panelWeb.test.ts` at the project root covers serving the build and the client boundary on a
recorded three-level run. `npm test` at the root runs it.
