// What a job on a site usually takes: the mean steps, tokens and time of the runs that went well.
// A finished run is compared against it; a run far over it is flagged.
import type { Baseline, Flag } from '../contracts.ts';
import { openLog, type LogPlace } from './jsonl.ts';

export type Measured = { steps: number; tokens: number; ms: number };

export interface Baselines {
  get(site: string, job: string): Baseline | undefined;
  /** Folds one more usual run into the mean. */
  learn(site: string, job: string, run: Measured): Baseline;
  all(): Baseline[];
}

const keyOf = (site: string, job: string): string => `${site}\u0000${job}`;

/** Kept in `file` (the latest line per site and job wins), or in memory without one. */
export function openBaselines(file?: LogPlace<Baseline>): Baselines {
  const log = openLog<Baseline>(file);
  const rows = new Map<string, Baseline>();
  for (const row of log.read()) rows.set(keyOf(row.site, row.job), row);
  return {
    get: (site, job) => {
      const row = rows.get(keyOf(site, job));
      return row ? { ...row } : undefined;
    },
    learn(site, job, run) {
      const prev = rows.get(keyOf(site, job)) ?? { site, job, steps: 0, tokens: 0, ms: 0, runs: 0 };
      const runs = prev.runs + 1;
      const mean = (old: number, value: number): number => old + (value - old) / runs;
      const next: Baseline = { site, job, steps: mean(prev.steps, run.steps), tokens: mean(prev.tokens, run.tokens), ms: mean(prev.ms, run.ms), runs };
      rows.set(keyOf(site, job), next);
      log.append(next);
      return { ...next };
    },
    all: () => [...rows.values()].map((row) => ({ ...row })),
  };
}

/** A baseline from fewer runs than this says too little to flag against. */
export const MIN_RUNS = 3;
/** A run is over when a measure is more than this many times its usual value. Time varies most. */
const LIMITS: Record<keyof Measured, number> = { steps: 1.5, tokens: 1.5, ms: 2 };
/** The worst ratio that makes a flag medium, and high. */
const MEDIUM = 2.5;
const HIGH = 4;

export type Over = { measure: keyof Measured; ratio: number };

/** The measures in which `run` is over `baseline`, worst first. Empty when it is a usual run. */
export function overBaseline(run: Measured, baseline: Baseline): Over[] {
  const over: Over[] = [];
  for (const measure of Object.keys(LIMITS) as Array<keyof Measured>) {
    const usual = baseline[measure];
    if (usual <= 0) continue;
    const ratio = run[measure] / usual;
    if (ratio > LIMITS[measure]) over.push({ measure, ratio });
  }
  return over.sort((a, b) => b.ratio - a.ratio);
}

export function severityOf(over: Over[]): Flag['severity'] {
  const worst = over[0]?.ratio ?? 0;
  return worst >= HIGH ? 'high' : worst >= MEDIUM ? 'medium' : 'low';
}
