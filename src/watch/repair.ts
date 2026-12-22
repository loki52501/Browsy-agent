// From a flag to a fix, once the flagged task has ended. The fixer reads the run and decides; a site
// note goes into the library, a recipe is made from the run's steps, tested three times and
// published, and a bug report is kept for the owner. Each repair is its own trace, so the Trace
// screen shows the fixer's reasoning and the recipe test beside the task that was flagged.
import { randomUUID } from 'node:crypto';
import type { BrowserProvider, Fix, FixId, Flag, TaskId } from '../contracts.ts';
import type { Telemetry } from '../monitor/Telemetry.ts';
import type { Fixer } from './fixer.ts';
import { openLog, type LogPlace } from './jsonl.ts';
import type { FileRecipeLibrary } from '../recipes/library.ts';
import { admit } from '../recipes/test.ts';
import type { WatchMonitor } from './monitor.ts';
import type { ToolSmith } from './toolSmith.ts';
import { agentsOf } from './traces.ts';

export type RepairDeps = {
  monitor: WatchMonitor;
  fixer: Fixer;
  smith: ToolSmith;
  library: FileRecipeLibrary;
  /** Where a new recipe is tested: a fresh browser per run. */
  browser: BrowserProvider;
  telemetry: Telemetry;
  /** Every fix and each change of its status, in this file (or Log); in memory without one. */
  file?: LogPlace<Fix>;
  log?: (line: string) => void;
};

export interface Repair {
  /** Runs the fixer on each open flag of a task that has ended, one flag at a time, and resolves with the fixes. */
  repair(task: TaskId): Promise<Fix[]>;
  fixes(): Fix[];
}

export function createRepair(deps: RepairDeps): Repair {
  const { monitor, fixer, library, telemetry } = deps;
  const log = deps.log ?? (() => undefined);
  const fixLog = openLog<Fix>(deps.file);
  const fixes = new Map(fixLog.read().map((fix) => [fix.id, fix]));
  const save = (fix: Fix): Fix => {
    fixes.set(fix.id, fix);
    fixLog.append(fix);
    return fix;
  };
  let queue: Promise<unknown> = Promise.resolve();

  /** One fix for a group of flags (one task, one site): every flag in it ends in a final state. */
  async function fixOne(flag: Flag, group: Flag[]): Promise<Fix> {
    const mark = (status: Flag['status']) => group.forEach((f) => monitor.setStatus(f.id, status));
    mark('fixing');
    const evidence = await fixer.collect(flag);
    const diagnosis = await fixer.diagnose(evidence);
    let fix = save({ id: `fix-${randomUUID()}` as FixId, flag: flag.id, kind: diagnosis.kind, what: diagnosis.what, change: diagnosis.change, status: 'proposed' });
    const settle = (status: Fix['status'], flagStatus: Flag['status'], line: string): Fix => {
      mark(flagStatus);
      log(line);
      return save({ ...fix, status });
    };
    // What the fixer learned is kept as a note for the next agent on the site when it cannot be a recipe.
    const asNote = async (why: string): Promise<Fix> => {
      settle('rejected', 'fixing', `Recipe from flag ${flag.id} not made (${why}); keeping it as a site note.`);
      const text = `A way that worked: ${diagnosis.what} ${diagnosis.change}`.slice(0, 1500);
      await library.addNote({ site: flag.site!, text, from: fix.id, at: Date.now() });
      fix = save({ id: `fix-${randomUUID()}` as FixId, flag: flag.id, kind: 'site_note', what: diagnosis.what, change: text, status: 'accepted' });
      return settle('accepted', 'fixed', `Site note for ${flag.site}: ${text}`);
    };

    if (fix.kind === 'bug_report') return settle('proposed', 'reported', `Bug report from flag ${flag.id}: ${fix.change}`);
    if (!flag.site) return settle('rejected', 'failed', `Fix ${fix.id} needs a site, and flag ${flag.id} names none.`);
    if (fix.kind === 'site_note') {
      await library.addNote({ site: flag.site, text: fix.change, from: fix.id, at: Date.now() });
      return settle('accepted', 'fixed', `Site note for ${flag.site}: ${fix.change}`);
    }

    // A recipe, from the steps of the agent the flags point at.
    const owner = evidence.run && agentsOf(evidence.run).find((agent) => agent.steps.some((step) => flag.evidence.includes(step.spanId)));
    if (!evidence.run || !owner || !diagnosis.recipe) return asNote('no agent run or recipe name to make it from');
    let draft;
    try {
      draft = await deps.smith.fromWorkingRun(evidence.run, { success: diagnosis.recipe.success, name: diagnosis.recipe.name, description: fix.change, problem: fix.what, agent: owner.task.agent, fix: fix.id });
    } catch (err) {
      return asNote(err instanceof Error ? err.message : String(err));
    }
    fix = save({ ...fix, status: 'testing' });
    const admission = await telemetry.span({ kind: 'tool', name: 'recipe_test', site: flag.site, attrs: { recipe: draft.name, success: diagnosis.recipe.success, steps: draft.steps.length } }, async (span) => {
      const result = await admit(draft, { library, browser: deps.browser });
      span.set({ version: result.recipe.id, verdict: result.verdict, runs: result.runs.map((run) => `${run.n}: ${run.detail}`) });
      if (result.verdict === 'fail') span.status('error', result.runs.find((run) => !run.passed)?.detail ?? 'failed');
      return result;
    });
    if (admission.verdict === 'fail') return asNote(`it failed its test: ${admission.runs.map((run) => run.detail).join('; ')}`);
    return settle('accepted', 'fixed', `Recipe ${admission.recipe.id} passed 3 of 3 and is on for ${flag.site}.`);
  }

  const RANK = { high: 0, medium: 1, low: 2 } as const;

  return {
    repair(task) {
      const run = queue.then(async () => {
        const done: Fix[] = [];
        // One fixer run per task and site: its flags (a loop is often a stall and over its time too) share one lesson.
        const open = monitor.flags().filter((f) => f.task === task && f.status === 'open');
        const sites = [...new Set(open.map((f) => f.site ?? ''))];
        for (const site of sites) {
          const group = open.filter((f) => (f.site ?? '') === site).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
          const lead = group[0]!;
          const flag: Flag = { ...lead, evidence: [...new Set(group.flatMap((f) => f.evidence))] };
          const name = `Fix ${group.map((f) => f.kind).join(', ')} on ${site || 'no site'}`;
          try {
            done.push(await telemetry.trace({ traceId: `fix-${lead.id}`, name, agent: 'fixer', attrs: { flag: lead.id, flags: group.map((f) => f.id), task } }, () => fixOne(flag, group)));
          } catch (err) {
            // Never back to open: a failed fix says why, and the flag is not tried again on its own.
            for (const f of group) monitor.setStatus(f.id, 'failed');
            log(`The fixer could not fix flags ${group.map((f) => f.id).join(', ')}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return done;
      });
      queue = run.catch(() => undefined);
      return run;
    },
    fixes: () => [...fixes.values()],
  };
}
