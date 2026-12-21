/**
 * A trace's agents as rows, top down: the orchestrator, each subordinate under it, each worker under
 * its subordinate. Every span counts for the nearest agent above it, so the rows add up to the trace.
 */
import { agentRoleOf } from "../api/parse.ts";
import type { AgentRole, LayerTimes, SpanRecord, SpanTokens } from "../api/types.ts";
import { roleAt } from "./domain.ts";

export interface AgentRow {
  /** The agent's task span. */
  span: SpanRecord;
  role: AgentRole;
  /** 1 for the trace's root agent, 2 under it, 3 under that. */
  level: number;
  /** The agent's own time by layer: its task span's and everything it did, agents under it left out. */
  layerMs: LayerTimes;
  turns: number;
  llmCalls: number;
  /** Browser actions (tool spans). */
  actions: number;
  tokens: SpanTokens;
  costUsd: number;
  /** Model calls with no price: the cost is a floor when this is above zero. */
  unpriced: number;
}

type Totals = Pick<AgentRow, "layerMs" | "turns" | "llmCalls" | "actions" | "tokens" | "costUsd" | "unpriced">;

export function agentRows(spans: SpanRecord[]): AgentRow[] {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  /** The agent a span counts for: the nearest task span at or above it. */
  const agentOf = (s: SpanRecord | undefined): SpanRecord | undefined => {
    for (let at = s; at; at = at.parentSpanId ? byId.get(at.parentSpanId) : undefined) if (at.kind === "task") return at;
    return undefined;
  };

  const totals = new Map<string, Totals>();
  /** Task spans by the agent above them; the trace's root agents are under `undefined`. */
  const under = new Map<string | undefined, SpanRecord[]>();
  for (const s of spans) {
    if (s.kind !== "task") continue;
    totals.set(s.spanId, {
      layerMs: { channel: 0, ai: 0, tools: 0, store: 0, owner: 0, runner: 0 },
      turns: 0,
      llmCalls: 0,
      actions: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      costUsd: 0,
      unpriced: 0,
    });
    const above = agentOf(s.parentSpanId ? byId.get(s.parentSpanId) : undefined)?.spanId;
    under.set(above, [...(under.get(above) ?? []), s]);
  }

  for (const s of spans) {
    const t = totals.get(agentOf(s)?.spanId ?? "");
    if (!t) continue;
    t.layerMs[s.layer] += s.selfMs;
    if (s.kind === "turn") t.turns += 1;
    if (s.kind === "tool") t.actions += 1;
    if (s.kind !== "llm") continue;
    t.llmCalls += 1;
    if (s.costUsd === null) t.unpriced += 1;
    else t.costUsd += s.costUsd;
    for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) t.tokens[k] += s.tokens?.[k] ?? 0;
  }

  const rows: AgentRow[] = [];
  const walk = (above: string | undefined, level: number) => {
    const agents = [...(under.get(above) ?? [])].sort((a, b) => a.startedAt - b.startedAt || a.spanId.localeCompare(b.spanId));
    for (const span of agents) {
      const t = totals.get(span.spanId);
      if (!t) continue;
      rows.push({ span, role: agentRoleOf(span) ?? roleAt(level), level, ...t });
      walk(span.spanId, level + 1);
    }
  };
  walk(undefined, 1);
  return rows;
}
