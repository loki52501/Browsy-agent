// From flags to fixes, as it went wrong live: every flag ends final, a recipe that cannot be built is kept
// as a site note, a bug report is reported, and one task's flags on a site get one fixer run.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Flag, FlagId, TaskId } from '../src/contracts.ts';
import { NOOP_TELEMETRY } from '../src/monitor/Telemetry.ts';
import { openRecipeLibrary } from '../src/recipes/library.ts';
import { createRepair } from '../src/watch/repair.ts';
import type { Diagnosis } from '../src/watch/fixer.ts';

const task = 't1' as TaskId;
const flag = (id: string, kind: Flag['kind'], severity: Flag['severity'], evidence: string[]): Flag => ({ id: id as FlagId, task, site: 'www.fandango.com', kind, severity, evidence, status: 'open', at: 1 });

function setup(diagnosis: Diagnosis, flags: Flag[]) {
  const all = new Map(flags.map((f) => [f.id, { ...f }]));
  const monitor = { flags: () => [...all.values()], setStatus: (id: FlagId, status: Flag['status']) => void (all.get(id)!.status = status) } as never;
  const seen: Flag[] = [];
  const fixer = { collect: async (f: Flag) => (seen.push(f), { flag: f, run: { spans: [] } } as never), diagnose: async () => diagnosis } as never;
  const smith = { fromWorkingRun: async () => Promise.reject(new Error('Step "run_js" cannot be repeated by a recipe.')) } as never;
  const library = openRecipeLibrary();
  const lines: string[] = [];
  const repair = createRepair({ monitor, fixer, smith, library, browser: {} as never, telemetry: NOOP_TELEMETRY, log: (l) => lines.push(l) });
  return { repair, all, seen, library, lines };
}

test("one task's flags on a site get one fixer run, with all their evidence; a recipe that cannot be built is kept as a site note", async () => {
  const recipe: Diagnosis = { kind: 'recipe', what: 'Seat maps open in a Check Seats pop-up.', change: 'Open the theater page, press Check Seats, save the /napi/ responses, read them.', recipe: { name: 'fandango_read_seat_maps', success: 'Seats' } };
  const { repair, all, seen, library, lines } = setup(recipe, [flag('a', 'stall', 'high', ['s1']), flag('b', 'loop', 'high', ['s2']), flag('c', 'over_baseline', 'low', ['s3'])]);
  const fixes = await repair.repair(task);
  assert.equal(seen.length, 1, 'one fixer run for the task and site');
  assert.deepEqual([...seen[0]!.evidence].sort(), ['s1', 's2', 's3']);
  assert.deepEqual([...all.values()].map((f) => f.status), ['fixed', 'fixed', 'fixed'], `never left open: ${lines.join(' | ')}`);
  assert.equal(fixes[0]?.kind, 'site_note');
  assert.match(library.notes()[0]?.text ?? '', /^A way that worked: Seat maps open in a Check Seats pop-up\. Open the theater page/);
});

test('a bug report is reported, not left open', async () => {
  const { repair, all, lines } = setup({ kind: 'bug_report', what: 'wait returns while a page script runs', change: 'wait should follow the script' }, [flag('a', 'error', 'high', ['s1'])]);
  await repair.repair(task);
  assert.equal(all.get('a' as FlagId)?.status, 'reported');
  assert.match(lines.join('\n'), /Bug report from flag a/);
});
