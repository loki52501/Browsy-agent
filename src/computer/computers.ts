// The agent's computer: one smol machine per user or per job, never shared between owners. It holds
// no key or credential, its network is blocked unless the owner names hosts, and when the work ends a
// user's machine is paused (it keeps its files, and resumes in about 0.65 s) and a job's is deleted.
// Each worker session works in its own folder, /work/<session>/, deleted when the request ends.
//
// Scripts written by a model run here, never in the service: the service only sends text and files.
import { createHash } from 'node:crypto';
import type { AgentComputer } from '../contracts.ts';
import type { ExecResult, Machine, Smol, SmolNetwork, SmolSource } from '../jobs/smol.ts';
import { SmolError } from '../jobs/smol.ts';
import { NOOP_TELEMETRY, type Telemetry } from '../monitor/Telemetry.ts';
import { LeaseBusy, type MachineLease, type Priority } from './lease.ts';

export type Owner = { kind: 'user'; user: string } | { kind: 'job'; job: string };
export type Language = 'python' | 'node' | 'sh';
export type Script = { language: Language; script: string; timeoutSeconds?: number };

/** Why there is no computer now: the lease was not free in time, or smol could not be reached. */
export class ComputerUnavailable extends Error {}

export interface Computer {
  readonly owner: Owner;
  readonly machineId: string;
  /** The worker session's folder: /work/<session>. Made on first use. */
  folder(session: string): string;
  /** Runs a script in the session's folder. A script still running after `timeoutSeconds` (default 60) is stopped: a check for a hung script. */
  run(session: string, script: Script): Promise<ExecResult>;
  putFile(path: string, body: string | Uint8Array): Promise<void>;
  getFile(path: string): Promise<string | null>;
}

export interface Computers {
  /**
   * The owner's computer, made the first time and resumed when paused. It holds the machine lease
   * from the first use until `release`. A live task waits at most `waitMs` (default 5 s) for the lease.
   */
  for(owner: Owner, opts?: { priority?: Priority; waitMs?: number; signal?: AbortSignal }): Promise<Computer>;
  /** Deletes a worker session's folder, if the owner's computer is in use. */
  endSession(owner: Owner, session: string): Promise<void>;
  /** The work ended: a user's machine is paused, a job's deleted, and the lease freed. */
  release(owner: Owner): Promise<void>;
  /** At startup: machines left by a crash are paused (users) or deleted (jobs). */
  tidy(): Promise<void>;
  /**
   * One request's use of its owner's computer: got on first use, shared with the owner's other open
   * requests. `close` deletes the folders of the request's sessions and, when no other request of the
   * owner still has it open, releases the machine.
   */
  forRequest(owner: Owner, opts?: { priority?: Priority; waitMs?: number }): { access: AgentComputer; close(): Promise<void> };
}

export type ComputerOptions = {
  smol: Smol;
  lease: MachineLease;
  /** The machine image: Python 3 with BeautifulSoup and lxml, and Node. */
  image: SmolSource;
  /** Hosts an owner's machine may reach; none means the network is blocked. */
  hostsFor?: (owner: Owner) => string[];
  resources?: { cpus: number; memoryMb: number };
  telemetry?: Telemetry;
};

const LABEL = 'browsy';
const OWNER = 'browsy-owner';
/** A paused machine's checkpoint is still being captured for a few seconds; tries to delete it before giving up. */
const CHECKPOINT_TRIES = 10;
const DEFAULT_TIMEOUT_S = 60;
/** smol pauses a machine left idle this long, so a machine we lose track of does not hold the slot. */
const IDLE_PAUSE_S = 300;
const INTERPRETER: Record<Language, { ext: string; run: string }> = {
  python: { ext: 'py', run: 'python3' },
  node: { ext: 'mjs', run: 'node' },
  sh: { ext: 'sh', run: 'sh' },
};

const hash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);
export const ownerKey = (owner: Owner): string => (owner.kind === 'user' ? `user-${hash(owner.user)}` : `job-${hash(owner.job)}`);
/** A folder name from a session id: letters, digits, dash and underscore only. */
const folderName = (session: string): string => session.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'session';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Held = { computer: Computer; machine: Machine; release: () => void; folders: Set<string> };

export function createComputers(opts: ComputerOptions): Computers {
  const { smol, lease } = opts;
  const telemetry = opts.telemetry ?? NOOP_TELEMETRY;
  const held = new Map<string, Held>();
  /** Open requests per owner: the machine is released when the last one closes. */
  const open = new Map<string, number>();
  const pending = new Map<string, Promise<Held>>();

  const step = <T>(name: string, attrs: Record<string, unknown>, fn: () => Promise<T>): Promise<T> => telemetry.span({ kind: 'engine', name, attrs }, () => fn());

  const network = (owner: Owner): SmolNetwork => {
    const hosts = opts.hostsFor?.(owner) ?? [];
    return hosts.length > 0 ? { mode: 'allowCidrs', hosts } : { mode: 'blocked' };
  };

  const dropCheckpoints = async (id: string): Promise<void> => {
    for (const checkpoint of await smol.checkpoints(id).catch(() => [])) {
      for (let n = 0; n < CHECKPOINT_TRIES && !(await smol.deleteCheckpoint(checkpoint).catch(() => true)); n++) await sleep(1000);
    }
  };

  /** Finds the owner's machine and has it running, or makes one. */
  const wake = async (owner: Owner): Promise<Machine> => {
    const key = ownerKey(owner);
    const [found] = await smol.list(`${OWNER}=${key}`);
    if (!found) {
      return telemetry.span({ kind: 'engine', name: 'computer create', attrs: { owner: key } }, async (span) => {
        const made = await smol.create({
          name: `browsy-${key}`,
          source: opts.image,
          resources: opts.resources ?? { cpus: 1, memoryMb: 1024 },
          network: network(owner),
          labels: { [LABEL]: 'computer', [OWNER]: key },
          idleAction: 'pause',
          autoStopSeconds: IDLE_PAUSE_S,
        });
        span.set({ where: `smol:${made.id}`, machine: made.id });
        return made;
      });
    }
    if (found.state === 'paused') {
      await step('computer resume', { owner: key, machine: found.id, where: `smol:${found.id}` }, () => smol.resume(found.id));
      void dropCheckpoints(found.id);
    }
    // A stopped machine starts on its next exec (about 5 s).
    return found;
  };

  const exec = async (machine: Machine, req: Parameters<Smol['exec']>[1]): Promise<ExecResult> => {
    try {
      return await smol.exec(machine.id, req);
    } catch (error) {
      // smol pauses a machine left idle; it answers 409 until resumed.
      if (!(error instanceof SmolError) || error.status !== 409) throw error;
      await smol.resume(machine.id);
      void dropCheckpoints(machine.id);
      return smol.exec(machine.id, req);
    }
  };

  const make = (owner: Owner, machine: Machine, release: () => void): Held => {
    const folders = new Set<string>();
    const ready = async (session: string): Promise<string> => {
      const folder = `/work/${folderName(session)}`;
      if (!folders.has(folder)) {
        await exec(machine, { command: ['mkdir', '-p', `${folder}/.scripts`] });
        folders.add(folder);
      }
      return folder;
    };
    let scripts = 0;
    const computer: Computer = {
      owner,
      machineId: machine.id,
      folder: (session) => `/work/${folderName(session)}`,
      async run(session, script) {
        const folder = await ready(session);
        const { ext, run } = INTERPRETER[script.language];
        const file = `${folder}/.scripts/${++scripts}.${ext}`;
        await smol.putFile(machine.id, file, script.script);
        const seconds = Math.max(1, Math.round(script.timeoutSeconds ?? DEFAULT_TIMEOUT_S));
        // timeout(1) stops a hung script; smol's own timeout is a little longer so the exit code says why.
        return exec(machine, { command: ['timeout', String(seconds), run, file], cwd: folder, timeoutSeconds: seconds + 10 });
      },
      async putFile(path, body) {
        const folder = /^\/work\/[^/]+/.exec(path)?.[0];
        if (folder) folders.add(folder);
        const parent = path.slice(0, path.lastIndexOf('/'));
        if (parent) await exec(machine, { command: ['mkdir', '-p', parent] });
        await smol.putFile(machine.id, path, body);
      },
      getFile: (path) => smol.getFile(machine.id, path),
    };
    return { computer, machine, release, folders };
  };

  const end = async (owner: Owner, entry: Held): Promise<void> => {
    const key = ownerKey(owner);
    try {
      if (owner.kind === 'job') await step('computer delete', { owner: key, machine: entry.machine.id, where: `smol:${entry.machine.id}` }, () => smol.remove(entry.machine.id).then(() => undefined));
      else {
        if (entry.folders.size > 0) await exec(entry.machine, { command: ['rm', '-rf', ...entry.folders] }).catch(() => undefined);
        await step('computer pause', { owner: key, machine: entry.machine.id, where: `smol:${entry.machine.id}` }, () => smol.pause(entry.machine.id));
      }
    } finally {
      entry.release();
    }
  };

  return {
    async for(owner, call = {}) {
      const key = ownerKey(owner);
      const have = held.get(key);
      if (have) return have.computer;
      const waiting = pending.get(key);
      if (waiting) return (await waiting).computer;
      const priority = call.priority ?? 'live';
      const start = (async (): Promise<Held> => {
        const release = await lease.acquire(priority, { ...(priority === 'live' ? { waitMs: call.waitMs ?? 5000 } : {}), ...(call.signal ? { signal: call.signal } : {}) }).catch((error) => {
          throw error instanceof LeaseBusy ? new ComputerUnavailable(`${error.message} Another task is using it.`) : error;
        });
        try {
          const entry = make(owner, await wake(owner), release);
          held.set(key, entry);
          return entry;
        } catch (error) {
          release();
          throw new ComputerUnavailable(`smol could not be reached: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
        }
      })();
      pending.set(key, start);
      try {
        return (await start).computer;
      } finally {
        pending.delete(key);
      }
    },
    async endSession(owner, session) {
      const entry = held.get(ownerKey(owner));
      const folder = `/work/${folderName(session)}`;
      if (!entry || !entry.folders.has(folder)) return;
      entry.folders.delete(folder);
      await exec(entry.machine, { command: ['rm', '-rf', folder] });
    },
    async release(owner) {
      const key = ownerKey(owner);
      const entry = held.get(key) ?? (await pending.get(key)?.catch(() => undefined));
      if (!entry) return;
      held.delete(key);
      await end(owner, entry);
    },
    forRequest(owner, call = {}) {
      const key = ownerKey(owner);
      open.set(key, (open.get(key) ?? 0) + 1);
      const sessions = new Set<string>();
      let used = false;
      const self = this;
      return {
        access: {
          async get() {
            const computer = await self.for(owner, call);
            used = true;
            return {
              machine: { id: computer.machineId, owner: key },
              // A session that asks for its folder is one whose folder this request deletes at the end.
              folder: (session: string) => (sessions.add(session), computer.folder(session)),
              run: (session: string, script: Script) => (sessions.add(session), computer.run(session, script)),
              putFile: (path: string, body: string | Uint8Array) => computer.putFile(path, body),
              getFile: (path: string) => computer.getFile(path),
            };
          },
        },
        async close() {
          const left = (open.get(key) ?? 1) - 1;
          if (left > 0) open.set(key, left);
          else open.delete(key);
          if (!used) return;
          for (const session of sessions) await self.endSession(owner, session).catch(() => undefined);
          if (left === 0) await self.release(owner);
        },
      };
    },
    async tidy() {
      for (const machine of await smol.list(`${LABEL}=computer`)) {
        const key = machine.labels?.[OWNER] ?? '';
        if (key.startsWith('job-')) await smol.remove(machine.id).catch(() => undefined);
        else if (machine.state === 'started') await smol.pause(machine.id).catch(() => undefined);
      }
    },
  };
}

