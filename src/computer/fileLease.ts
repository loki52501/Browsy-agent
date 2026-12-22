// The machine lease across processes: the service and a tool job (its own process) take the same
// lock file in the data folder, so only one of them runs a smol machine at a time. A live task that
// waits leaves a marker file; background work does not take the lock while one is there, and a
// background holder sees it (liveWaiting) and gives way. A lock left by a process that has died is taken over.
import { mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LeaseBusy, type MachineLease, type Priority } from './lease.ts';

const POLL_MS = 100;
const LOCK = 'machine.lock';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};
const pidIn = (text: string): number => Number(/"pid":(\d+)/.exec(text)?.[1] ?? 0);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function createFileLease(dir: string): MachineLease {
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, LOCK);
  let markers = 0;

  /** Live markers of processes still alive; those of dead ones are removed. */
  const wanting = (): string[] =>
    readdirSync(dir).filter((name) => {
      if (!name.endsWith('.want')) return false;
      const pid = Number(name.split('-')[1]);
      if (alive(pid)) return true;
      rmSync(join(dir, name), { force: true });
      return false;
    });

  const tryTake = (priority: Priority): boolean => {
    try {
      const fd = openSync(lock, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, priority, at: Date.now() }));
      closeSync(fd);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const held = (() => {
        try {
          return readFileSync(lock, 'utf8');
        } catch {
          return '';
        }
      })();
      const pid = pidIn(held);
      if (held && pid !== 0 && !alive(pid)) rmSync(lock, { force: true });
      return false;
    }
  };

  return {
    held: () => {
      try {
        return alive(pidIn(readFileSync(lock, 'utf8')));
      } catch {
        return false;
      }
    },
    liveWaiting: () => wanting().length > 0,
    async acquire(priority, opts = {}) {
      const until = opts.waitMs === undefined ? Infinity : Date.now() + opts.waitMs;
      const marker = priority === 'live' ? join(dir, `live-${process.pid}-${++markers}.want`) : undefined;
      if (marker) closeSync(openSync(marker, 'w'));
      try {
        for (;;) {
          if ((priority === 'live' || wanting().length === 0) && tryTake(priority)) break;
          if (opts.signal?.aborted) throw new LeaseBusy('The wait for the machine was stopped.');
          if (Date.now() >= until) throw new LeaseBusy(`The machine was not free within ${Math.round(opts.waitMs! / 1000)} s.`);
          await sleep(POLL_MS);
        }
      } finally {
        if (marker) rmSync(marker, { force: true });
      }
      let done = false;
      return () => {
        if (done) return;
        done = true;
        try {
          if (pidIn(readFileSync(lock, 'utf8')) === process.pid) rmSync(lock, { force: true });
        } catch {
          // Already gone.
        }
      };
    },
  };
}

/** The machine's one shared lease folder: BROWSY_LEASE_DIR, or ~/.browsy/lease. The live service, tool jobs and every test run take it. */
export const leaseDir = (env: Record<string, string | undefined> = process.env): string => env.BROWSY_LEASE_DIR || join(homedir(), '.browsy', 'lease');
export const sharedLease = (env: Record<string, string | undefined> = process.env): MachineLease => createFileLease(leaseDir(env));
