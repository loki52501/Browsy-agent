// The live service's "a request is in flight" marker. While any task of the live service is queued,
// running or waiting, it keeps ~/.browsy/live/inflight (BROWSY_LIVE_DIR) holding its pid and the task
// count. Tool jobs, recipe tests and exploration runs that open Notte wait while it is there, so the
// live service's browsers are the only ones on the Notte account then. A marker of a dead pid is ignored.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const liveDir = (env: Record<string, string | undefined> = process.env): string => env.BROWSY_LIVE_DIR || join(homedir(), '.browsy', 'live');
const markerOf = (env: Record<string, string | undefined>): string => join(liveDir(env), 'inflight');

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Sets the marker to `tasks` in flight (removed at 0). Only the live service calls this. */
export function markInFlight(tasks: number, env: Record<string, string | undefined> = process.env): void {
  const marker = markerOf(env);
  if (tasks <= 0) return void rmSync(marker, { force: true });
  mkdirSync(liveDir(env), { recursive: true });
  writeFileSync(marker, JSON.stringify({ pid: process.pid, tasks, at: new Date().toISOString() }));
}

/** How many tasks the live service has in flight now (0 when no live service runs, or its marker is stale). */
export function liveInFlight(env: Record<string, string | undefined> = process.env): number {
  try {
    const { pid, tasks } = JSON.parse(readFileSync(markerOf(env), 'utf8')) as { pid: number; tasks: number };
    return alive(pid) ? tasks : 0;
  } catch {
    return 0;
  }
}

/** Waits while the live service has a request in flight; for tool jobs, recipe tests and exploration runs. */
export async function waitForLiveIdle(opts: { env?: Record<string, string | undefined>; log?: (line: string) => void; pollMs?: number } = {}): Promise<void> {
  let told = false;
  while (liveInFlight(opts.env) > 0) {
    if (!told) (opts.log ?? console.log)('The live Browsy service has a request in flight; waiting until it is idle.');
    told = true;
    await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 2000));
  }
}
