// The panel over a folder of recorded spans, with no service behind it: CATScan's screens on a past
// run. It only reads; nothing is recorded, summarized or cleaned up.
//
//   node explore/imax/scripted.ts               prints "Spans are in <run folder>/monitor."
//   node web/scripts/panel.ts <run folder>      then open http://127.0.0.1:4317/monitor
//
// The run folder is the one that holds monitor/telemetry.jsonl (a service's data folder works too).
// A second argument sets the port.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMonitorApi } from '../../src/monitor/http/router.ts';
import { LiveHub } from '../../src/monitor/liveHub.ts';
import { followFileTelemetry } from '../../src/monitor/store/file.ts';
import { startPanel } from '../../src/panel/server.ts';
import { openStore } from '../../src/store.ts';

export async function servePanel(opts: { dataDir: string; port?: number; screens?: string }): Promise<{ url: string; close(): Promise<void> }> {
  const dir = join(opts.dataDir, 'monitor');
  if (!existsSync(join(dir, 'telemetry.jsonl'))) throw new Error(`No recorded spans in ${opts.dataDir}: it has no monitor/telemetry.jsonl.`);
  // Follows the folder as another process writes it: a run shows while it runs.
  const telemetry = followFileTelemetry(dir);
  const none = { endpoint: 'none', model: 'none' };
  const panel = await startPanel({
    store: openStore({ defaults: { lead: none, judge: none } }),
    control: { start() {}, deliver() {}, stop() {} },
    router: { endpoints: () => [] },
    port: opts.port ?? 4317,
    monitor: createMonitorApi({
      store: telemetry,
      hub: new LiveHub(),
      codeVersion: 'viewer',
      startedAt: Date.now(),
      monitor: { mode: 'on', payloads: 'full', payloadDays: 0, spanDays: 0, store: 'file' },
      models: () => ({}),
      recorder: () => ({ queued: 0, dropped: 0 }),
    }),
    screens: opts.screens,
  });
  return {
    url: panel.url,
    async close() {
      await panel.close();
      await telemetry.close();
    },
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const [dataDir, port] = process.argv.slice(2);
  if (!dataDir) {
    console.error('Usage: node web/scripts/panel.ts <run folder> [port]');
    process.exit(2);
  }
  const panel = await servePanel({ dataDir: resolve(dataDir), port: port === undefined ? undefined : Number(port) });
  console.log(`CATScan on ${resolve(dataDir)}: ${panel.url}/monitor  (Ctrl-C stops it)`);
}
