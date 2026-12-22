// From a flag to a fix, once the flagged task has ended. The fixer reads the run and decides; a site
// note goes into the library, a learned tool is made from the run's steps, tested three times and
// published, and a bug report is kept for the owner. Each repair is its own trace, so the Trace
// screen shows the fixer's reasoning and the tool test beside the task that was flagged.
import { randomUUID } from 'node:crypto';
import type { BrowserProvider, Fix, FixId, Flag, TaskId } from '../contracts.ts';
import type { Telemetry } from '../monitor/Telemetry.ts';
import type { Fixer } from './fixer.ts';
import { openLog } from './jsonl.ts';
import type { LearnedTools } from './learned.ts';
import type { FileToolLibrary } from './library.ts';
import type { WatchMonitor } from './monitor.ts';
import { admit, type ToolSmith } from './toolSmith.ts';
import { agentsOf } from './traces.ts';

export type RepairDeps = {
  monitor: WatchMonitor;
  fixer: Fixer;
  smith: ToolSmith;
  library: FileToolLibrary;
  learned: LearnedTools;
  /** False: a learned_tool fix is not built, because building one runs model-written code here. */
  learnTools?: boolean;
  /** Where a new tool is tested: a fresh browser per run. */
  browser: BrowserProvider;
  telemetry: Telemetry;
  /** Every fix and each change of its status; in memory without one. */
  file?: string;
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

  async function fixOne(flag: Flag): Promise<Fix> {
    monitor.setStatus(flag.id, 'fixing');
    const evidence = await fixer.collect(flag);
    const diagnosis = await fixer.diagnose(evidence);
    let fix = save({ id: `fix-${randomUUID()}` as FixId, flag: flag.id, kind: diagnosis.kind, what: diagnosis.what, change: diagnosis.change, status: 'proposed' });
    const settle = (status: Fix['status'], flagStatus: Flag['status'], line: string): Fix => {
      monitor.setStatus(flag.id, flagStatus);
      log(line);
      return save({ ...fix, status });
    };

    if (fix.kind === 'bug_report') return settle('proposed', 'open', `Bug report from flag ${flag.id}: ${fix.change}`);
    if (!flag.site) return settle('rejected', 'open', `Fix ${fix.id} needs a site, and flag ${flag.id} names none.`);
    if (fix.kind === 'site_note') {
      await library.addNote({ site: flag.site, text: fix.change, from: fix.id, at: Date.now() });
      return settle('accepted', 'fixed', `Site note for ${flag.site}: ${fix.change}`);
    }

    if (deps.learnTools === false) return settle('rejected', 'open', `Fix ${fix.id} asks for a learned tool, and learned tools are off until recipes replace them.`);
    // A learned tool, from the steps of the agent the flag points at.
    const owner = evidence.run && agentsOf(evidence.run).find((agent) => agent.steps.some((step) => flag.evidence.includes(step.spanId)));
    if (!evidence.run || !owner || !diagnosis.tool) return settle('rejected', 'open', `Fix ${fix.id}: no agent run or tool name to learn a tool from.`);
    const draft = await deps.smith.fromWorkingRun(evidence.run, { success: diagnosis.tool.success, name: diagnosis.tool.name, description: fix.change, agent: owner.task.agent, fix: fix.id });
    fix = save({ ...fix, status: 'testing' });
    const admission = await telemetry.span({ kind: 'tool', name: 'tool_test', site: flag.site, attrs: { tool: draft.name, success: diagnosis.tool.success } }, async (span) => {
      const result = await admit(draft, { library, browser: deps.browser });
      span.set({ version: result.version.id, verdict: result.verdict, runs: result.runs.map((run) => `${run.n}: ${run.detail}`) });
      if (result.verdict === 'fail') span.status('error', result.runs.find((run) => !run.passed)?.detail ?? 'failed');
      return result;
    });
    if (admission.verdict === 'fail') return settle('rejected', 'open', `Tool ${admission.version.id} failed its test: ${admission.runs.map((run) => run.detail).join('; ')}`);
    const unloaded = await deps.learned.refresh();
    for (const line of unloaded) log(`Learned tool not loaded: ${line}`);
    return settle('accepted', 'fixed', `Tool ${admission.version.id} passed 3 of 3 and is on for ${flag.site}.`);
  }

  return {
    repair(task) {
      const run = queue.then(async () => {
        const done: Fix[] = [];
        // Two flags on the same steps (a loop of failing clicks is also an error streak) get one fix.
        const covered = new Map<string, Flag['status']>();
        for (const flag of monitor.flags().filter((f) => f.task === task && f.status === 'open')) {
          const earlier = flag.evidence.length > 0 && flag.evidence.every((span) => covered.has(span)) ? covered.get(flag.evidence[0]!) : undefined;
          if (earlier) {
            monitor.setStatus(flag.id, earlier);
            continue;
          }
          const name = `Fix ${flag.kind} on ${flag.site ?? 'no site'}`;
          try {
            const fix = await telemetry.trace({ traceId: `fix-${flag.id}`, name, agent: 'fixer', attrs: { flag: flag.id, task } }, () => fixOne(flag));
            done.push(fix);
            const status = monitor.flags().find((f) => f.id === flag.id)?.status ?? 'open';
            for (const span of flag.evidence) covered.set(span, status);
          } catch (err) {
            monitor.setStatus(flag.id, 'open');
            log(`The fixer could not fix flag ${flag.id}: ${err instanceof Error ? err.message : String(err)}`);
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
