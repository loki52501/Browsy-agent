import { useMemo } from "react";
import type { SpanRecord } from "../api/types.ts";
import { LAYERS } from "../lib/domain.ts";
import { ms } from "../lib/format.ts";

/** A machine the request's work ran on: the service, a model, a browser, a smol machine. */
export interface Lane {
  key: string;
  kind: "service" | "model" | "browser" | "smol";
  label: string;
  sub: string;
}

const ORDER: Record<Lane["kind"], number> = { service: 0, model: 1, browser: 2, smol: 3 };

/** The lane of a span: a model call by its provider and model, else attrs.where, else the service. */
export function laneOf(span: SpanRecord, service: Lane): Lane {
  if (span.kind === "llm") {
    // By model alone: a call still running has no provider recorded yet, and should not get a lane of its own.
    const model = span.model ?? "model";
    return { key: `model:${model}`, kind: "model", label: model, sub: span.providerId ? `${span.providerId} model` : "model" };
  }
  const where = typeof span.attrs.where === "string" ? span.attrs.where : null;
  if (!where || where.startsWith("service:")) return service;
  const [kind, ...rest] = where.split(":");
  const id = rest.join(":");
  if (kind === "smol") {
    const owner = typeof span.attrs.owner === "string" ? span.attrs.owner : null;
    return { key: where, kind: "smol", label: `smol ${id.replace(/^mach-/, "").slice(0, 8)}`, sub: owner ? `computer of ${owner}` : "computer" };
  }
  if (kind === "chrome") return { key: where, kind: "browser", label: "Chrome", sub: "local, on the service" };
  return { key: where, kind: "browser", label: `${kind === "notte" ? "Notte" : kind} ${id.slice(0, 8)}`, sub: "browser session" };
}

/** The service's own lane, named by the host the root span recorded. */
export function serviceLane(spans: SpanRecord[]): Lane {
  const root = spans.find((s) => s.parentSpanId === null && typeof s.attrs.where === "string");
  const host = root ? String(root.attrs.where).replace(/^service:/, "") : "";
  return { key: "service", kind: "service", label: "Browsy service", sub: host || "this machine" };
}

/** Spans worth a bar: work, not the agent and turn spans that hold it; an engine span only where it is somewhere else than its parent. */
function shown(spans: SpanRecord[], service: Lane): Array<{ span: SpanRecord; lane: Lane }> {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const out: Array<{ span: SpanRecord; lane: Lane }> = [];
  for (const span of spans) {
    if (span.kind === "task" || span.kind === "turn") continue;
    const lane = laneOf(span, service);
    if (span.kind === "engine") {
      const parent = span.parentSpanId ? byId.get(span.parentSpanId) : undefined;
      if (parent && laneOf(parent, service).key === lane.key) continue;
    }
    out.push({ span, lane });
  }
  return out;
}

/** One row per machine, with each span's bar at its time: work moving from the service to a model, a browser or a computer. */
export function Lanes(props: { spans: SpanRecord[]; t0: number; total: number; selected: string | null; onSelect: (s: SpanRecord) => void; now?: number | null }) {
  const { spans, t0, total, selected, onSelect } = props;
  const service = useMemo(() => serviceLane(spans), [spans]);
  const bars = useMemo(() => shown(spans, service), [spans, service]);
  const lanes = useMemo(() => {
    const seen = new Map<string, { lane: Lane; first: number; count: number }>([[service.key, { lane: service, first: -Infinity, count: 0 }]]);
    for (const { span, lane } of bars) {
      const at = seen.get(lane.key);
      if (at) {
        at.count++;
        // A model lane first seen on a call still running learns its provider from a later one.
        if (at.lane.sub === "model" && lane.sub !== "model") at.lane = lane;
      }
      else seen.set(lane.key, { lane, first: span.startedAt, count: 1 });
    }
    return [...seen.values()].sort((a, b) => ORDER[a.lane.kind] - ORDER[b.lane.kind] || a.first - b.first);
  }, [bars, service]);
  const x = (at: number) => ((at - t0) / total) * 100;
  return (
    <div className="lanes" role="list" aria-label="Machines">
      {lanes.map(({ lane, count }) => (
        <div key={lane.key} className="tl-row lane-row" role="listitem" data-lane={lane.kind}>
          <div className="tl-label lane-label" title={`${lane.label}, ${lane.sub}`}>
            <i className={`lane-dot lane-${lane.kind}`} aria-hidden="true" />
            <span className="name">{lane.label}</span>
            <span className="agent">{lane.sub}</span>
          </div>
          <div className="tl-track">
            {bars
              .filter((b) => b.lane.key === lane.key)
              .map(({ span }) => (
                <button
                  key={span.spanId}
                  type="button"
                  className="tl-bar lane-bar"
                  data-status={span.status}
                  data-open={span.attrs.open === true ? "" : undefined}
                  aria-pressed={selected === span.spanId}
                  aria-label={`${span.name}, ${ms(span.durationMs)}`}
                  title={`${span.name} · ${ms(span.durationMs)}${span.attrs.open === true ? " · running" : ""}`}
                  onClick={() => onSelect(span)}
                  style={{ left: `${x(span.startedAt)}%`, width: `${(span.durationMs / total) * 100}%`, ["--c" as string]: LAYERS[span.layer].color }}
                />
              ))}
            {props.now ? <span className="lane-now" style={{ left: `${x(props.now)}%` }} aria-hidden="true" /> : null}
          </div>
          <div className="tl-dur">{count}</div>
        </div>
      ))}
    </div>
  );
}
