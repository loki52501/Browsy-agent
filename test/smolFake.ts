// A smol account in memory, for the computer tests: machines with labels and states, pause and
// resume, and the one-running-machine rule (resume is refused while another runs). With `root`, exec
// runs the command on this machine with each machine's paths under root/<machine id>, so a script
// really runs; without it exec only records the call.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ExecResult, Machine, MachineSpec, Smol } from '../src/jobs/smol.ts';
import { SmolError } from '../src/jobs/smol.ts';

export type FakeSmol = {
  smol: Smol;
  specs: MachineSpec[];
  machines: Map<string, Machine & { spec: MachineSpec }>;
  calls: string[];
  execs: Array<{ id: string; command: string[]; cwd?: string; timeoutSeconds?: number }>;
  /** Makes every call fail as if smol could not be reached. */
  down(on: boolean): void;
  /** Pauses a machine as smol's idle rule would. */
  idlePause(id: string): void;
};

export function fakeSmol(opts: { root?: string } = {}): FakeSmol {
  const machines = new Map<string, Machine & { spec: MachineSpec }>();
  const specs: MachineSpec[] = [];
  const calls: string[] = [];
  const execs: FakeSmol['execs'] = [];
  const files = new Map<string, string>();
  let isDown = false;
  const at = (id: string, path: string): string => join(opts.root ?? '', id, path);
  const guard = (what: string): void => {
    calls.push(what);
    if (isDown) throw new TypeError('fetch failed');
  };
  const machine = (id: string) => {
    const m = machines.get(id);
    if (!m) throw new SmolError(404, `smol: machine ${id} not found`);
    return m;
  };
  const smol: Smol = {
    async create(spec) {
      guard('create');
      if ([...machines.values()].some((m) => m.state === 'started')) throw new SmolError(429, 'smol POST /v1/machines: one running machine');
      specs.push(spec);
      const id = `mach-${machines.size + 1}`;
      const m = { id, state: 'started', source: spec.source, labels: spec.labels ?? {}, spec };
      machines.set(id, m);
      return m;
    },
    async exec(id, req): Promise<ExecResult> {
      guard(`exec ${id}`);
      const m = machine(id);
      if (m.state === 'paused') throw new SmolError(409, `smol POST /v1/machines/${id}/exec: 409 conflict`);
      m.state = 'started';
      const command = Array.isArray(req.command) ? req.command : ['sh', '-c', req.command];
      execs.push({ id, command, ...(req.cwd ? { cwd: req.cwd } : {}), ...(req.timeoutSeconds ? { timeoutSeconds: req.timeoutSeconds } : {}) });
      if (!opts.root) return { stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      const local = command.map((arg) => (arg.startsWith('/work') ? at(id, arg) : arg));
      const cwd = req.cwd ? at(id, req.cwd) : at(id, '/');
      mkdirSync(cwd, { recursive: true });
      const started = Date.now();
      const r = spawnSync(local[0]!, local.slice(1), { cwd, encoding: 'utf8' });
      return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.status ?? 1, durationMs: Date.now() - started };
    },
    async putFile(id, path, body) {
      guard(`put ${path}`);
      machine(id);
      const text = typeof body === 'string' ? body : Buffer.from(body).toString('utf8');
      files.set(`${id}:${path}`, text);
      if (opts.root) {
        mkdirSync(dirname(at(id, path)), { recursive: true });
        writeFileSync(at(id, path), text);
      }
    },
    async getFile(id, path) {
      guard(`get ${path}`);
      if (opts.root) {
        try {
          return readFileSync(at(id, path), 'utf8');
        } catch {
          return null;
        }
      }
      return files.get(`${id}:${path}`) ?? null;
    },
    metrics: async () => ({}),
    async stop(id) {
      guard(`stop ${id}`);
      machine(id).state = 'stopped';
    },
    async remove(id) {
      guard(`remove ${id}`);
      machines.delete(id);
      return {};
    },
    async pause(id) {
      guard(`pause ${id}`);
      machine(id).state = 'paused';
    },
    async resume(id) {
      guard(`resume ${id}`);
      if ([...machines.values()].some((m) => m.id !== id && m.state === 'started')) throw new SmolError(422, `smol POST /v1/machines/${id}/resume: 422 unprocessable`);
      machine(id).state = 'started';
    },
    checkpoints: async () => [],
    deleteCheckpoint: async () => true,
    export: async () => ({}),
    async list(label) {
      guard(`list ${label ?? ''}`);
      const [key, value] = (label ?? '').split('=');
      return [...machines.values()].filter((m) => !key || m.labels?.[key] === value);
    },
    credentials: async () => [],
  };
  return {
    smol,
    specs,
    machines,
    calls,
    execs,
    down: (on) => void (isDown = on),
    idlePause: (id) => void (machine(id).state = 'paused'),
  };
}
