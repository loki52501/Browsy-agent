// The IMAX multi-agent run, scripted, in real headless Chrome on the local test site: one trace whose
// task spans are the run, its two leads, and each worker under the lead whose findings started it.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scriptedRun } from '../explore/imax/scripted.ts';
import { findChrome } from '../src/browser/local.ts';
import { createFileTelemetry } from '../src/monitor/store/file.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the IMAX run';

test('the IMAX run is one trace of three levels: the run, the leads under it, each worker under the lead that found its show', { skip }, async () => {
  const out = mkdtempSync(join(tmpdir(), 'browsy-imax-'));
  try {
    const { traceId, report } = await scriptedRun(out);
    // Read back from the files, as a later process would.
    const store = createFileTelemetry(join(out, 'monitor'));
    const spans = await store.listSpans(traceId);
    const summary = await store.getSummary(traceId);
    await store.close();

    const agents = new Map(spans.filter((s) => s.kind === 'task').map((s) => [s.agent, s]));
    const parentOf = (name: string) => spans.find((s) => s.spanId === agents.get(name)?.parentSpanId)?.agent ?? null;
    const roleOf = (name: string) => agents.get(name)?.attrs.role;
    assert.deepEqual([...agents.keys()].sort(), ['Dune 7:00p', 'Dune 9:30p', 'Dune lead', 'Hexed 8:15p', 'Hexed lead', 'IMAX scripted run']);
    assert.deepEqual([parentOf('IMAX scripted run'), roleOf('IMAX scripted run')], [null, 'orchestrator']);
    for (const lead of ['Dune lead', 'Hexed lead']) assert.deepEqual([parentOf(lead), roleOf(lead)], ['IMAX scripted run', 'subordinate']);
    for (const [worker, lead] of [['Dune 7:00p', 'Dune lead'], ['Dune 9:30p', 'Dune lead'], ['Hexed 8:15p', 'Hexed lead']] as const) {
      assert.deepEqual([parentOf(worker), roleOf(worker), agents.get(worker)?.attrs.outcome], [lead, 'worker', 'done']);
    }
    assert.ok(spans.every((s) => s.traceId === traceId));
    // The browser work of each agent is in its own browser: one session per agent.
    assert.equal(spans.filter((s) => s.kind === 'engine' && s.name === 'open').length, 5);
    const refused = spans.find((s) => s.kind === 'tool' && s.name === 'run_js');
    assert.deepEqual([refused?.agent, refused?.status], ['Dune 9:30p', 'blocked']);
    assert.ok(summary);
    assert.deepEqual([summary.agents, summary.status, summary.scripts], [6, 'done', 1]);
    assert.ok(summary.costUsd > 0);
    assert.match(report, /task Dune 9:30p .*\[worker\]/);
    assert.match(report, /^Agents:$/m);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
