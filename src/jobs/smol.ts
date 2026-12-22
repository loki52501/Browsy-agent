// The part of smol's cloud API a tool job uses (measured calls: docs/explore/smol.md). Request bodies
// are never logged or put in an error: an error carries the method, path, status and smol's own reply.
export type SmolNetwork = { mode: 'blocked' } | { mode: 'open' } | { mode: 'allowCidrs'; hosts?: string[]; cidrs?: string[] };
export type SmolSource = { type: 'image' | 'smolmachine'; reference: string; arch?: string };

export type MachineSpec = {
  name: string;
  source: SmolSource;
  resources?: { cpus: number; memoryMb: number };
  network: SmolNetwork;
  /** Names of stored credentials. The guest sees a placeholder in each one's variable, never its value. */
  credentials?: string[];
  env?: Record<string, string>;
  labels?: Record<string, string>;
  /** What smol does to an idle machine after `autoStopSeconds`: pause keeps memory and processes, resumes in about 0.65 s. */
  idleAction?: 'stop' | 'pause';
  autoStopSeconds?: number;
};

export type Machine = { id: string; state: string; source: SmolSource; resources?: { cpus: number; memoryMb: number }; labels?: Record<string, string> };
export type ExecResult = { stdout: string; stderr: string; exitCode: number; durationMs: number };
export type Metrics = { memoryMb?: number; rssMb?: number; memoryLimitMb?: number; cpuMillis?: number; diskUsedMb?: number };
export type Credential = { name: string; envVar?: string; hosts: string[]; createdAt: string; updatedAt: string };

export class SmolError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Smol {
  create(spec: MachineSpec): Promise<Machine>;
  exec(id: string, req: { command: string | string[]; cwd?: string; env?: Record<string, string>; stdin?: string; user?: string; background?: boolean; timeoutSeconds?: number }): Promise<ExecResult>;
  putFile(id: string, path: string, body: string | Uint8Array, mode?: string): Promise<void>;
  /** Null when the file is not there. */
  getFile(id: string, path: string): Promise<string | null>;
  metrics(id: string): Promise<Metrics>;
  stop(id: string): Promise<void>;
  /** Deletes the machine, stopping it first if smol asks; resolves with what it cost when smol says. */
  remove(id: string): Promise<{ costMicros?: number; uptimeSeconds?: number }>;
  /**
   * Freezes a machine with its memory and processes. A paused machine does not hold the account's one
   * running slot (docs/explore/smol.md, section 5); resuming one needs that slot, and smol refuses with 422 while another runs.
   */
  pause(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  /** The machine's checkpoints. A pause leaves one that outlives the resume, so it is deleted after. */
  checkpoints(id: string): Promise<string[]>;
  /** Resolves false while the checkpoint is still being captured (smol answers 409); true once gone. */
  deleteCheckpoint(checkpointId: string): Promise<boolean>;
  /** Packs a stopped machine's disk into the account's registry; resolves with smol's reply. */
  export(id: string): Promise<unknown>;
  list(label?: string): Promise<Machine[]>;
  credentials(): Promise<Credential[]>;
}

export function smolClient(opts: { apiKey: string; baseUrl?: string; fetch?: typeof fetch }): Smol {
  const base = (opts.baseUrl ?? 'https://api.smolmachines.com').replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;

  async function call(method: string, path: string, body?: unknown, raw?: { bytes: string | Uint8Array }): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = { authorization: `Bearer ${opts.apiKey}` };
    let payload: BodyInit | undefined;
    if (raw) {
      headers['content-type'] = 'application/octet-stream';
      payload = raw.bytes as BodyInit;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const response = await doFetch(base + path, { method, headers, body: payload });
    return { status: response.status, text: await response.text() };
  }
  async function json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await call(method, path, body);
    if (r.status >= 300) throw new SmolError(r.status, `smol ${method} ${path}: ${r.status} ${r.text.slice(0, 300)}`);
    return (r.text ? JSON.parse(r.text) : null) as T;
  }
  const filePath = (id: string, path: string): string => `/v1/machines/${id}/files/${path.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')}`;

  return {
    create: (spec) => json<Machine>('POST', '/v1/machines', { ...spec, start: true, waitReady: true }),
    exec: (id, req) => json<ExecResult>('POST', `/v1/machines/${id}/exec?output=text`, req),
    async putFile(id, path, bytes, mode = '0644') {
      const r = await call('PUT', `${filePath(id, path)}?mode=${mode}`, undefined, { bytes });
      if (r.status >= 300) throw new SmolError(r.status, `smol PUT file ${path}: ${r.status} ${r.text.slice(0, 300)}`);
    },
    async getFile(id, path) {
      const r = await call('GET', filePath(id, path));
      if (r.status === 404) return null;
      if (r.status >= 300) throw new SmolError(r.status, `smol GET file ${path}: ${r.status} ${r.text.slice(0, 300)}`);
      return r.text;
    },
    metrics: (id) => json<Metrics>('GET', `/v1/machines/${id}/metrics`),
    async stop(id) {
      await json('POST', `/v1/machines/${id}/stop`);
    },
    async remove(id) {
      let r = await call('DELETE', `/v1/machines/${id}?includeUsage=true`);
      if (r.status === 409) {
        await call('POST', `/v1/machines/${id}/stop`);
        r = await call('DELETE', `/v1/machines/${id}?includeUsage=true`);
      }
      if (r.status === 404) return {};
      if (r.status >= 300) throw new SmolError(r.status, `smol DELETE machine ${id}: ${r.status} ${r.text.slice(0, 300)}`);
      const body = (r.text ? JSON.parse(r.text) : {}) as { cost?: { totalMicros?: number }; usage?: { totalUptimeSeconds?: number } };
      return { costMicros: body.cost?.totalMicros, uptimeSeconds: body.usage?.totalUptimeSeconds };
    },
    async pause(id) {
      await json('POST', `/v1/machines/${id}/pause`);
    },
    async resume(id) {
      await json('POST', `/v1/machines/${id}/resume`);
    },
    async checkpoints(id) {
      const body = await json<{ checkpoints?: { id?: string }[] } | { id?: string }[] | null>('GET', `/v1/machines/${id}/checkpoints`);
      const list = Array.isArray(body) ? body : (body?.checkpoints ?? []);
      return list.flatMap((c) => (typeof c?.id === 'string' ? [c.id] : []));
    },
    async deleteCheckpoint(checkpointId) {
      const r = await call('DELETE', `/v1/checkpoints/${encodeURIComponent(checkpointId)}`);
      if (r.status === 409) return false;
      if (r.status === 404 || r.status < 300) return true;
      throw new SmolError(r.status, `smol DELETE checkpoint ${checkpointId}: ${r.status} ${r.text.slice(0, 300)}`);
    },
    export: (id) => json<unknown>('POST', `/v1/machines/${id}/export`),
    list: (label) => json<Machine[]>('GET', `/v1/machines${label ? `?label=${encodeURIComponent(label)}` : ''}`),
    credentials: () => json<Credential[]>('GET', '/v1/credentials'),
  };
}
