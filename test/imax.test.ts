// The IMAX multi-agent run, scripted, in real headless Chrome on the local test site: one trace whose
// task spans are the orchestrator, a lead per film under it, and under each lead the worker that found
// the film's shows and one worker per show.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scriptedRun } from '../explore/imax/scripted.ts';
import { findChrome } from '../src/browser/local.ts';
import { createFileTelemetry } from '../src/monitor/store/file.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the IMAX run';

test('the IMAX run is one trace of three levels: the orchestrator, the leads under it, each worker under the lead that started it', { skip }, async () => {
  const out = mkdtempSync(join(tmpdir(), 'browsy-imax-'));
  try {
    const { traceId, answer, report } = await scriptedRun(out);
    assert.match(answer, /^Back rows checked\.\n.*dune-lead \[done\] Dune: 2 show\(s\).*\n.*hexed-lead \[done\] Hexed: 1 show\(s\)/);
    // Read back from the files, as a later process would.
    const store = createFileTelemetry(join(out, 'monitor'));
    const spans = await store.listSpans(traceId);
    const summary = await store.getSummary(traceId);
    await store.close();

    const ROOT = '/imax-scripted-run';
    const agents = new Map(spans.filter((s) => s.kind === 'task').map((s) => [s.agent, s]));
    const parentOf = (path: string) => spans.find((s) => s.spanId === agents.get(path)?.parentSpanId)?.agent ?? null;
    const roleOf = (path: string) => agents.get(path)?.attrs.role;
    const workers = { 'dune-lead': ['dune-shows', 'dune-7-00p', 'dune-9-30p'], 'hexed-lead': ['hexed-shows', 'hexed-8-15p'] };
    assert.deepEqual([...agents.keys()].sort(), [ROOT, ...Object.entries(workers).flatMap(([lead, names]) => [`${ROOT}/${lead}`, ...names.map((name) => `${ROOT}/${lead}/${name}`)])].sort());
    assert.deepEqual([parentOf(ROOT), roleOf(ROOT)], [null, 'orchestrator']);
    for (const [lead, names] of Object.entries(workers)) {
      assert.deepEqual([parentOf(`${ROOT}/${lead}`), roleOf(`${ROOT}/${lead}`)], [ROOT, 'subordinate']);
      for (const name of names) {
        const worker = `${ROOT}/${lead}/${name}`;
        assert.deepEqual([parentOf(worker), roleOf(worker), agents.get(worker)?.attrs.outcome], [`${ROOT}/${lead}`, 'worker', 'done']);
      }
    }
    assert.ok(spans.every((s) => s.traceId === traceId));
    // Only workers browse, each in a browser of its own.
    const opens = spans.filter((s) => s.kind === 'engine' && s.name === 'open');
    assert.equal(opens.length, 5);
    assert.ok(opens.every((s) => roleOf(s.agent) === 'worker'));
    const refused = spans.find((s) => s.kind === 'tool' && s.name === 'run_js');
    assert.deepEqual([refused?.agent, refused?.status], [`${ROOT}/dune-lead/dune-9-30p`, 'blocked']);
    const searched = spans.find((s) => s.kind === 'tool' && s.name === 'type' && s.agent.endsWith('hexed-8-15p'));
    assert.deepEqual([searched?.attrs.label, searched?.attrs.effect, searched?.attrs.job], ['type e2 (textbox "Search"): ok.', 'navigated', 'worker']);
    assert.ok(summary);
    assert.deepEqual([summary.agents, summary.status, summary.scripts, summary.llmCalls], [8, 'done', 1, 28]);
    assert.ok(summary.costUsd > 0);
    assert.match(report, /task dune-9-30p .*\[worker\]/);
    assert.match(report, /^Agents:$/m);
    assert.match(report, /^ {6}worker +dune-9-30p +\S+ {2}4 turns {2}4 model calls {2}3 actions/m);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
