/**
 * Tables the screens read: the CATS layers, the span kinds and statuses, the agent roles. Values
 * mirror Browsy's src/monitor/model.ts (values there, types here), so the compiler checks every key.
 */
import type { AgentRole, SPAN_KINDS, SpanKind, SpanLayer, SpanPhase, SpanStatus } from "../api/types.ts";

export const PRODUCT = { architecture: "CATS", monitor: "CATScan" } as const;

export interface LayerMeta {
  label: string;
  letter: string;
  /** CSS custom property holding the layer's hue. */
  color: string;
  blurb: string;
}

export const LAYERS: Record<SpanLayer, LayerMeta> = {
  channel: { label: "Channel", letter: "C", color: "var(--l-channel)", blurb: "how a request comes in and the answer goes out" },
  ai: { label: "AI", letter: "A", color: "var(--l-ai)", blurb: "every model call" },
  tools: { label: "Tools", letter: "T", color: "var(--l-tools)", blurb: "what the agents do in the browser" },
  store: { label: "Store", letter: "S", color: "var(--l-store)", blurb: "what the service knows" },
  owner: { label: "Waiting for you", letter: "", color: "var(--saffron)", blurb: "questions an agent asked you" },
  runner: { label: "Runner glue", letter: "", color: "var(--glue)", blurb: "the loop's own work between calls" },
};

export const ALL_LAYERS = Object.keys(LAYERS) as SpanLayer[];

/** Mirror of SPAN_KINDS in src/monitor/model.ts; `satisfies` fails the build if they drift. */
export const KIND_LAYER = {
  "channel.in": "channel",
  "channel.out": "channel",
  task: "runner",
  turn: "runner",
  llm: "ai",
  tool: "tools",
  engine: "tools",
  anomaly: "runner",
  wait: "owner",
} as const satisfies typeof SPAN_KINDS & Record<SpanKind, SpanLayer>;

export const SPAN_KIND_NAMES = Object.keys(KIND_LAYER) as SpanKind[];

export const SPAN_STATUSES = Object.keys({
  ok: 0, error: 0, blocked: 0, timeout: 0, stalled: 0, cancelled: 0, unknown: 0,
} satisfies Record<SpanStatus, 0>) as SpanStatus[];

export const SPAN_PHASES = Object.keys({ answer: 0, after_answer: 0 } satisfies Record<SpanPhase, 0>) as SpanPhase[];

/** An agent's place in its request's tree, top down. Mirror of AGENT_ROLES in src/monitor/model.ts. */
export const ROLES: Record<AgentRole, { label: string; does: string }> = {
  orchestrator: { label: "Orchestrator", does: "plans the request and starts the agents under it" },
  subordinate: { label: "Subordinate", does: "takes one part of the request and may start workers" },
  worker: { label: "Worker", does: "does one job in its own browser" },
};

export const ROLE_ORDER = Object.keys(ROLES) as AgentRole[];

/** The role at a depth of the agent tree (1 is the root); past three levels it is still a worker. */
export function roleAt(level: number): AgentRole {
  return ROLE_ORDER[Math.min(Math.max(level, 1), ROLE_ORDER.length) - 1] ?? "worker";
}

export type Tone = "done" | "needs" | "failed" | "neutral" | "running";

/** Status words, from task statuses and span statuses, to the three colours the owner already knows. */
const TONES: Record<string, Tone> = {
  done: "done",
  ok: "done",
  waiting_user: "needs",
  blocked: "needs",
  stalled: "needs",
  queued: "needs",
  failed: "failed",
  error: "failed",
  timeout: "failed",
  running: "running",
};

export function toneOf(status: string): Tone {
  return TONES[status] ?? "neutral";
}
