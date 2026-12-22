import { useMemo, useState, type ReactNode } from "react";
import { api } from "../api/http.ts";
import { agentRoleOf, anomalyOf, promptOf, type Anomaly } from "../api/parse.ts";
import type { SpanDetailResponse, SpanRecord, TraceDetailResponse } from "../api/types.ts";
import { CatsStrip } from "../components/CatsStrip.tsx";
import { JsonView } from "../components/Code.tsx";
import { Lanes, laneOf, serviceLane, type Lane } from "../components/Lanes.tsx";
import { browserSessions, Replay } from "../components/Replay.tsx";
import { ErrorState, ExportMenu, Loaded, Loading, Metrics, Sheet, Status, Tabs, Tag } from "../components/ui.tsx";
import { agentRows } from "../lib/agents.ts";
import { LAYERS, ROLES } from "../lib/domain.ts";
import { bytes, callCost, ms, num, pct, shortId, tokens, totalCost, usd, when } from "../lib/format.ts";
import { useLiveReload } from "../lib/live.ts";
import { useLoad } from "../lib/load.ts";
import { href, Link, setParams, useLocation } from "../lib/router.tsx";

interface Node {
  span: SpanRecord;
  depth: number;
  children: Node[];
}

/** Spans as a tree by parent; a span whose parent is not stored (still open, or lost) is a root. */
/** A browser span: the browser session's own work (open, observe, act, close), not a computer or recipe step. */
const isBrowserSpan = (s: SpanRecord): boolean => s.kind === "engine" && !s.name.startsWith("computer ") && !s.name.startsWith("recipe ");
const usedBrowser = (spans: SpanRecord[]): boolean => spans.some(isBrowserSpan);

function buildTree(spans: SpanRecord[]): Node[] {
  const byId = new Map(spans.map((s) => [s.spanId, { span: s, depth: 0, children: [] as Node[] }]));
  const roots: Node[] = [];
  for (const n of byId.values()) {
    const p = n.span.parentSpanId ? byId.get(n.span.parentSpanId) : undefined;
    if (p) p.children.push(n);
    else roots.push(n);
  }
  const sortRec = (ns: Node[], depth: number) => {
    ns.sort((a, b) => a.span.startedAt - b.span.startedAt || a.span.spanId.localeCompare(b.span.spanId));
    for (const n of ns) {
      n.depth = depth;
      sortRec(n.children, depth + 1);
    }
  };
  sortRec(roots, 0);
  return roots;
}

/** Rows open by default: each agent and its turns, so the tree of agents shows; leaves stay folded. */
function openByDefault(s: SpanRecord): boolean {
  return s.kind === "task" || s.kind === "turn";
}

function label(s: SpanRecord): string {
  if (s.kind === "llm") return `${s.name}${s.model ? ` (${s.model.replace(/^claude-/, "")})` : ""}`;
  if (s.kind === "channel.in") return `in: ${s.name}${s.attrs.routing ? ` → ${String(s.attrs.routing)}` : ""}`;
  if (s.kind === "channel.out") return `out: ${s.name}`;
  if (s.kind === "anomaly") return `anomaly: ${s.name}`;
  if (s.kind === "wait") return `waiting for you: ${s.name.replace(/_/g, " ")}`;
  if (s.kind === "engine") return s.name.startsWith("computer ") || s.name.startsWith("recipe ") ? s.name : `browser ${s.name}`;
  if (s.kind === "tool" && s.name === "web_search" && typeof s.attrs.query === "string") return `web search: ${s.attrs.query}`;
  return s.name;
}

/** What a browser action acted on ("link "About us"", an address), from the tool span's label. */
function toolTarget(s: SpanRecord): string | null {
  const what = s.kind === "tool" ? s.attrs.label : null;
  if (typeof what !== "string") return null;
  return (what.startsWith(`${s.name} `) ? what.slice(s.name.length + 1) : what) || null;
}

function niceStep(total: number): number {
  const steps = [1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000];
  return steps.find((s) => total / s <= 8) ?? 1_200_000;
}

function axisLabel(v: number): string {
  if (v === 0) return "0s";
  if (v < 60_000) return `${v / 1000}s`;
  return v % 60_000 === 0 ? `${v / 60_000}m` : `${Math.floor(v / 60_000)}m${(v % 60_000) / 1000}s`;
}

export function TracePage({ id }: { id: string }) {
  const loc = useLocation();
  const selected = loc.params.get("span");
  const load = useLoad(() => api.trace(id), [id]);
  // Live: each span as it starts and ends, with no refresh; the poll serves a viewer with no feed.
  useLiveReload(load.reload, { traceId: id, pollMs: load.data?.live ? 2000 : null });
  return (
    <>
      <Link className="crumb" to={href("/monitor/traces")}>
        ‹ Traces
      </Link>
      <Loaded load={load} rows={14}>
        {(d) => <TraceView d={d} selected={selected} />}
      </Loaded>
    </>
  );
}

const select = (s: SpanRecord) => setParams({ span: s.spanId });

function TraceView({ d, selected }: { d: TraceDetailResponse; selected: string | null }) {
  const t = d.summary;
  const tree = useMemo(() => buildTree(d.spans), [d.spans]);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // A span linked to from another screen shows: every row above it opens.
  const aboveSelected = useMemo(() => {
    const parentOf = new Map(d.spans.map((s) => [s.spanId, s.parentSpanId]));
    const out = new Set<string>();
    for (let p = selected ? parentOf.get(selected) : null; p && !out.has(p); p = parentOf.get(p)) out.add(p);
    return out;
  }, [d.spans, selected]);
  const isOpen = (s: SpanRecord) => open[s.spanId] ?? (openByDefault(s) || aboveSelected.has(s.spanId));
  const t0 = Math.min(t.startedAt, ...d.spans.map((s) => s.startedAt));
  const t1 = Math.max(t0 + 1000, ...d.spans.map((s) => s.startedAt + s.durationMs));
  const total = t1 - t0;
  const step = niceStep(total);
  const x = (at: number) => ((at - t0) / total) * 100;

  const rows: Node[] = [];
  const walk = (ns: Node[]) => {
    for (const n of ns) {
      rows.push(n);
      if (n.children.length && isOpen(n.span)) walk(n.children);
    }
  };
  walk(tree);

  const leaves = (n: Node): SpanRecord[] => (n.children.length === 0 ? [n.span] : n.children.flatMap(leaves));
  const selectedSpan = selected ? d.spans.find((s) => s.spanId === selected) ?? null : null;

  const marks: Array<{ at: number; text: string }> = [];
  if (t.firstUpdateMs !== null && t.firstUpdateMs !== t.answerMs) marks.push({ at: t.startedAt + t.firstUpdateMs, text: "first update" });
  if (t.answerMs !== null) marks.push({ at: t.startedAt + t.answerMs, text: "answer" });

  return (
    <div className="stack">
      <div>
        <h1 className="trace-title casual">{t.goal}</h1>
        <div className="trace-meta">
          <Status value={t.status} />
          <span>{t.channel ?? "no channel"}</span>
          <span className="mono">{when(t.startedAt)}</span>
          <span>
            took <b className="mono">{ms(t.wallMs)}</b>
          </span>
          <span>
            cost <b className="mono">{totalCost(t.costUsd, t.llmCalls, t.unpricedCalls)}</b>
          </span>
          <Link to={href("/monitor/traces", { codeVersion: t.codeVersion })} title="Requests on this code version">
            <Tag mono>{t.codeVersion}</Tag>
          </Link>
          <Link to={href("/monitor/traces", { settingsHash: t.settingsHash })} title={`Model settings: ${JSON.stringify(t.settings)}`}>
            <Tag mono>settings {t.settingsHash}</Tag>
          </Link>
          <span className="mono muted" title={t.traceId}>
            trace {shortId(t.traceId)}
          </span>
          {d.live ? <Tag tone="needs">running: more spans arrive as it works</Tag> : null}
          {!d.live && !usedBrowser(d.spans) ? <Tag>no browser</Tag> : null}
          <span style={{ marginLeft: "auto" }}>
            <ExportMenu name={`trace-${shortId(t.traceId)}`} rows={() => d.spans.map((s) => ({ ...s }))} />
          </span>
        </div>
      </div>
      <CatsStrip layerMs={t.layerMs} />
      <Metrics
        items={[
          { label: "First update", value: ms(t.firstUpdateMs), sub: t.queueMs ? `${ms(t.queueMs)} in the queue` : "no queue" },
          { label: "Answer", value: ms(t.answerMs), sub: `work ${ms(t.workMs)} across ${t.agents} agents` },
          { label: "Waited for you", value: ms(t.ownerWaitMs), sub: `${t.waits} questions` },
          { label: "Model calls", value: num(t.llmCalls), sub: `${tokens(t.tokens.input + t.tokens.cacheRead + t.tokens.cacheWrite)} in, ${tokens(t.tokens.output)} out` },
          { label: "Cache read", value: pct(t.tokens.cacheRead / (t.tokens.input + t.tokens.cacheRead + t.tokens.cacheWrite || 1)), sub: "of input tokens" },
          { label: "Tool calls", value: num(t.toolCalls), sub: `${t.toolErrors} failed, ${t.anomalies} anomalies` },
          { label: "Cost", value: totalCost(t.costUsd, t.llmCalls, t.unpricedCalls), sub: t.unpricedCalls ? `${t.unpricedCalls} of ${t.llmCalls} model calls not priced` : `${usd(t.afterAnswerCostUsd)} after the answer` },
        ]}
      />
      <Sheet title="Machines" aside="where each step ran, in time order: click a bar for its span" flush>
        <div className="timeline">
          <Lanes spans={d.spans} t0={t0} total={total} selected={selected} onSelect={select} now={d.live ? Date.now() : null} />
        </div>
      </Sheet>
      {browserSessions(d.spans).map((id) => (
        <Sheet key={id} title={`Browser ${id.slice(0, 8)}`} aside="the Notte replay, in step with the steps: click a step to jump to it">
          <Replay sessionId={id} spans={d.spans} selected={selected} onSelect={select} live={d.live} />
        </Sheet>
      ))}
      <AgentTable spans={d.spans} selected={selected} />
      <div className="trace-layout">
        <Sheet title="Timeline" aside={`${num(d.spans.length)} spans, ${t.turns} turns, ${t.agents} agents, ${t.scripts} code actions`} flush>
          <div className="timeline" role="tree" aria-label="Span timeline">
            <div className="tl-head">
              <div>Span</div>
              <div className="tl-axis">
                {Array.from({ length: Math.floor(total / step) + 1 }, (_, k) => (
                  <span key={k} style={{ left: `${x(t0 + k * step)}%` }}>
                    {axisLabel(k * step)}
                  </span>
                ))}
                {marks.map((m) => (
                  <span key={m.text} className="tl-mark-label" style={{ left: `${x(m.at)}%`, top: 19 }}>
                    {m.text}
                  </span>
                ))}
              </div>
              <div style={{ textAlign: "right" }}>Time</div>
            </div>
            {rows.map((n) => {
              const s = n.span;
              const kids = n.children.length > 0;
              const folded = kids && !isOpen(s);
              const container = kids && !folded;
              const role = agentRoleOf(s);
              const target = toolTarget(s);
              return (
                <div
                  key={s.spanId}
                  className={`tl-row ${s.kind === "turn" || s.kind === "task" ? "group-start" : ""}`}
                  role="treeitem"
                  aria-level={n.depth + 1}
                  aria-expanded={kids ? !folded : undefined}
                  aria-selected={selected === s.spanId}
                  tabIndex={0}
                  onClick={() => select(s)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") select(s);
                    if (e.key === "ArrowRight" && kids) setOpen((o) => ({ ...o, [s.spanId]: true }));
                    if (e.key === "ArrowLeft" && kids) setOpen((o) => ({ ...o, [s.spanId]: false }));
                  }}
                  data-kind={s.kind}
                >
                  <div className="tl-label" style={{ paddingLeft: 10 + n.depth * 14 }}>
                    {kids ? (
                      <button
                        className="twisty"
                        aria-label={folded ? "Unfold" : "Fold"}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpen((o) => ({ ...o, [s.spanId]: folded }));
                        }}
                      >
                        {folded ? "▸" : "▾"}
                      </button>
                    ) : (
                      <span className="twisty" />
                    )}
                    <i style={{ width: 8, height: 8, borderRadius: 2, flex: "none", background: LAYERS[s.layer].color }} />
                    <span className={s.kind === "turn" || s.kind === "task" ? "name" : "name mono"} style={{ fontWeight: s.kind === "turn" || s.kind === "task" ? 600 : undefined, flex: target ? "none" : undefined }}>
                      {label(s)}
                    </span>
                    {role ? <span className="agent">{ROLES[role].label.toLowerCase()}</span> : null}
                    {target ? <span className="agent target" title={target}>{target}</span> : null}
                    {s.status !== "ok" ? <Status value={s.status} label="" /> : null}
                  </div>
                  <div className="tl-track">
                    {Array.from({ length: Math.floor(total / step) + 1 }, (_, k) => (
                      <span key={k} className="gridl" style={{ left: `${x(t0 + k * step)}%` }} />
                    ))}
                    {marks.map((m) => (
                      <span key={m.text} className="gridl" style={{ left: `${x(m.at)}%`, background: "var(--graphite)", opacity: 0.5 }} />
                    ))}
                    <span
                      className={`tl-bar ${container ? "container" : ""} ${s.kind === "wait" ? "wait" : ""}`}
                      data-status={s.status}
                      style={{ left: `${x(s.startedAt)}%`, width: `${(s.durationMs / total) * 100}%`, ["--c" as string]: LAYERS[s.layer].color }}
                    />
                    {folded
                      ? leaves(n)
                          .filter((l) => l !== s)
                          .map((l) => (
                            <span key={l.spanId} className={`tl-bar ${l.kind === "wait" ? "wait" : ""}`} data-status={l.status} style={{ left: `${x(l.startedAt)}%`, width: `${(l.durationMs / total) * 100}%`, ["--c" as string]: LAYERS[l.layer].color }} />
                          ))
                      : null}
                    {s.durationMs / total > 0.08 && !container ? null : (
                      <span className="tl-bar-label" style={x(s.startedAt + s.durationMs) > 86 ? { right: `calc(${100 - x(s.startedAt)}% + 4px)` } : { left: `calc(${x(s.startedAt + s.durationMs)}% + 4px)` }}>
                        {s.kind === "turn" || s.kind === "task" ? "" : ms(s.durationMs)}
                      </span>
                    )}
                  </div>
                  <div className="tl-dur">{ms(s.durationMs)}</div>
                </div>
              );
            })}
          </div>
        </Sheet>
        <SpanPanel span={selectedSpan} t0={t.startedAt} spans={d.spans} links={d.links} />
      </div>
    </div>
  );
}

/** The request's agents, top down, each with its own time by layer, tokens and cost. */
function AgentTable({ spans, selected }: { spans: SpanRecord[]; selected: string | null }) {
  const rows = useMemo(() => agentRows(spans), [spans]);
  if (rows.length === 0) return null;
  return (
    <Sheet title="Agents" aside="Each agent's own work; the agents under it are their own rows" flush>
      <div className="table-wrap">
        <table className="data" aria-label="Agents">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Role</th>
              <th>Outcome</th>
              <th className="num">Time</th>
              <th title="The agent's own time by layer: Channel, AI, Tools, Store, waiting for you, runner glue">Time by layer</th>
              <th className="num">Turns</th>
              <th className="num">Model calls</th>
              <th className="num">Actions</th>
              <th className="num" title="Input tokens not read from the cache">Tokens in</th>
              <th className="num" title="Input tokens read from the cache">Cached</th>
              <th className="num">Tokens out</th>
              <th className="num">Cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => {
              const s = a.span;
              const worked = Object.values(a.layerMs).some((v) => v > 0);
              return (
                <tr key={s.spanId} className="clickable" aria-selected={selected === s.spanId ? true : undefined} tabIndex={0} onClick={() => select(s)} onKeyDown={(e) => e.key === "Enter" && select(s)}>
                  <td className="goal" style={{ paddingLeft: 10 + (a.level - 1) * 18 }}>
                    <span className="casual" title={s.agent}>{s.agent}</span>
                  </td>
                  <td>
                    <Tag>{ROLES[a.role].label}</Tag>
                  </td>
                  <td>
                    <Status value={typeof s.attrs.outcome === "string" ? s.attrs.outcome : s.attrs.open === true ? "running" : s.status} />
                  </td>
                  <td className="num">{ms(s.durationMs)}</td>
                  <td title={Object.entries(a.layerMs).filter(([, v]) => v > 0).map(([l, v]) => `${LAYERS[l as keyof typeof LAYERS].label} ${ms(v)}`).join(", ")}>
                    {worked ? <div style={{ width: 140 }}><CatsStrip layerMs={a.layerMs} variant="compact" legend={false} /></div> : null}
                  </td>
                  <td className="num">{num(a.turns)}</td>
                  <td className="num">{num(a.llmCalls)}</td>
                  <td className="num">{num(a.actions)}</td>
                  <td className="num">{tokens(a.tokens.input + a.tokens.cacheWrite)}</td>
                  <td className="num">{tokens(a.tokens.cacheRead)}</td>
                  <td className="num">{tokens(a.tokens.output)}</td>
                  <td className="num" title={a.unpriced ? `${a.unpriced} model calls have no price` : undefined}>
                    {a.llmCalls === 0 ? <span className="muted">–</span> : totalCost(a.costUsd, a.llmCalls, a.unpriced)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Sheet>
  );
}

type TabId = "summary" | "prompt" | "reply" | "io" | "anomaly";

type Flow = { spans: SpanRecord[]; links: TraceDetailResponse["links"] };

function SpanPanel({ span, t0, spans, links }: { span: SpanRecord | null; t0: number } & Flow) {
  if (!span)
    return (
      <Sheet title="Selected span" className="side-panel">
        <div className="state" style={{ padding: "24px 8px" }}>
          <h3>Pick a row in the timeline</h3>
          <p>Its prompt and reply, or its input and result, show here.</p>
        </div>
      </Sheet>
    );
  return <SpanDetail key={span.spanId} span={span} t0={t0} spans={spans} links={links} />;
}

/** What came into the span and from which span, and what went out to which: each a click away, to follow one piece of data across machines. */
function FlowView({ span, spans, links }: { span: SpanRecord } & Flow) {
  const byId = useMemo(() => new Map(spans.map((s) => [s.spanId, s])), [spans]);
  const service = useMemo(() => serviceLane(spans), [spans]);
  const came = links.filter((l) => l.to === span.spanId);
  const went = links.filter((l) => l.from === span.spanId);
  const row = (other: SpanRecord | undefined, what: string, dir: "in" | "out", key: string) =>
    other ? (
      <li key={key}>
        <span className="muted">{dir === "in" ? `from (${what}):` : `${what}:`}</span>{" "}
        <button type="button" className="linkish mono" onClick={() => select(other)}>
          {label(other)}
        </button>{" "}
        <span className="muted">on {laneOf(other, service).label}</span>
      </li>
    ) : null;
  return (
    <div className="flow">
      <h3 className="io-head">Came in</h3>
      {came.length ? <ul>{came.map((l, i) => row(byId.get(l.from), l.what, "in", `in-${i}`))}</ul> : <p className="muted">Nothing linked: it started from its parent span.</p>}
      <h3 className="io-head">Went out</h3>
      {went.length ? <ul>{went.map((l, i) => row(byId.get(l.to), l.what, "out", `out-${i}`))}</ul> : <p className="muted">Nothing linked.</p>}
    </div>
  );
}

function SpanDetail({ span, t0, spans, links }: { span: SpanRecord; t0: number } & Flow) {
  const load = useLoad(() => api.span(span.spanId), [span.spanId]);
  const anomaly = anomalyOf(span);
  const isLlm = span.kind === "llm";
  const d = load.data;
  const none = !span.hasPayload;
  const tabs: Array<{ id: TabId; label: string; disabled?: boolean }> = [
    { id: "summary", label: "Summary" },
    ...(isLlm
      ? [
          { id: "prompt" as const, label: "Prompt", disabled: none },
          { id: "reply" as const, label: "Reply", disabled: none },
        ]
      : [{ id: "io" as const, label: "Input and result", disabled: none }]),
    ...(anomaly ? [{ id: "anomaly" as const, label: "Anomaly" }] : []),
  ];
  const [tab, setTab] = useState<TabId>(isLlm ? "prompt" : anomaly ? "anomaly" : "io");
  const active = tabs.some((t) => t.id === tab && !t.disabled) ? tab : "summary";

  return (
    <section className="sheet side-panel" aria-label="Selected span">
      <div className="sheet-head">
        <h2 className="mono">{label(span)}</h2>
        <div className="aside">
          <Status value={span.status} />
        </div>
      </div>
      <Tabs value={active} tabs={tabs} onChange={setTab} />
      <div className="sheet-body">
        {active === "summary" ? (
          <>
            <Summary span={span} t0={t0} where={laneOf(span, serviceLane(spans))} />
            <hr className="rule" />
            <FlowView span={span} spans={spans} links={links} />
          </>
        ) : active === "anomaly" && anomaly ? (
          <AnomalyView anomaly={anomaly} />
        ) : load.error ? (
          <ErrorState message={load.error} retry={load.reload} />
        ) : !d ? (
          <Loading rows={8} />
        ) : (
          <PayloadBody tab={active} d={d} />
        )}
      </div>
    </section>
  );
}

function PayloadBody({ tab, d }: { tab: TabId; d: SpanDetailResponse }) {
  const io = d.payload;
  if (!io) return <p className="muted">Nothing was stored for this span.</p>;
  if (tab === "prompt") return <Prompt value={io.input} size={io.inputBytes} />;
  if (tab === "reply") return <JsonView value={io.output} label="Reply" />;
  return (
    <>
      <h3 className="io-head">
        Input <span className="mono muted">{bytes(io.inputBytes)}</span>
      </h3>
      <TextOrJson value={io.input} label="Input" />
      <h3 className="io-head">
        Result <span className="mono muted">{bytes(io.outputBytes)}</span>
      </h3>
      <TextOrJson value={io.output} label="Result" />
    </>
  );
}

function AnomalyView({ anomaly }: { anomaly: Anomaly }) {
  return (
    <>
      <dl className="kv">
        <dt>Type</dt>
        <dd className="mono">{anomaly.type}</dd>
        <dt>Severity</dt>
        <dd>{anomaly.severity ?? "–"}</dd>
        <dt>Remedy</dt>
        <dd>{anomaly.remedy ? anomaly.remedy.replace(/_/g, " ") : "none"}</dd>
        <dt>At step</dt>
        <dd className="mono">{anomaly.step ?? "–"}</dd>
        <dt>Site</dt>
        <dd className="mono">{anomaly.site ?? "–"}</dd>
      </dl>
      {Object.keys(anomaly.evidence).length ? (
        <>
          <hr className="rule" />
          <JsonView value={anomaly.evidence} label="Evidence" />
        </>
      ) : null}
    </>
  );
}

function Prompt({ value, size }: { value: unknown; size: number }) {
  const prompt = promptOf(value);
  if (!prompt) return <JsonView value={value} label="Prompt" />;
  return (
    <div aria-label="Prompt">
      <dl className="kv" style={{ marginBottom: 10 }}>
        <dt>System</dt>
        <dd>
          {prompt.system ? (
            <details>
              <summary className="mono">{num(prompt.system.length)} characters</summary>
              <pre className="json">{prompt.system}</pre>
            </details>
          ) : (
            <span className="muted">none</span>
          )}
        </dd>
        <dt>Tools</dt>
        <dd className="mono">{prompt.tools.length ? prompt.tools.join(", ") : "none"}</dd>
        <dt>Size</dt>
        <dd className="mono">{bytes(size)}</dd>
      </dl>
      {prompt.messages.map((m, i) => (
        <div className="msg" key={i}>
          <div className="role">{m.role}</div>
          {m.text ? <div style={{ whiteSpace: "pre-wrap" }}>{m.text}</div> : null}
          {m.calls.map((call, j) => (
            <JsonView key={j} value={call} />
          ))}
        </div>
      ))}
    </div>
  );
}

function Summary({ span, t0, where }: { span: SpanRecord; t0: number; where: Lane }) {
  const role = agentRoleOf(span);
  const rows: Array<[string, ReactNode]> = [
    ["Kind", <span className="mono">{span.kind}</span>],
    ["Ran on", <span>{where.label} <span className="muted">({where.sub})</span></span>],
    ["Layer", LAYERS[span.layer].label],
    ["Agent", span.agent],
    ...(role ? ([["Role", <span title={ROLES[role].does}>{ROLES[role].label}</span>]] as Array<[string, ReactNode]>) : []),
    ["Status", <Status value={span.status} />],
    ...(span.error ? ([["Error", <span style={{ color: "var(--brick)" }}>{span.error}</span>]] as Array<[string, ReactNode]>) : []),
    ["Started", <span className="mono">+{ms(span.startedAt - t0)}</span>],
    ["Duration", <span className="mono">{ms(span.durationMs)}</span>],
    ["Own time", <span className="mono">{ms(span.selfMs)}</span>],
    ...(span.model ? ([["Model", <span className="mono">{span.providerId ? `${span.providerId}: ` : ""}{span.model}</span>]] as Array<[string, ReactNode]>) : []),
    ...(span.tokens
      ? ([["Tokens", <span className="mono">{`${tokens(span.tokens.input)} fresh, ${tokens(span.tokens.cacheRead)} cache read, ${tokens(span.tokens.cacheWrite)} cache write, ${tokens(span.tokens.output)} out`}</span>]] as Array<[string, ReactNode]>)
      : []),
    ...(span.kind === "llm" || span.costUsd !== null ? ([["Cost", <span className="mono">{callCost(span.costUsd)}{span.phase === "after_answer" ? " (after the answer)" : ""}</span>]] as Array<[string, ReactNode]>) : []),
    ...(span.site ? ([["Site", <Link to={href("/monitor/traces", { site: span.site })} className="mono">{span.site}</Link>]] as Array<[string, ReactNode]>) : []),
  ];
  const attrs = Object.fromEntries(Object.entries(span.attrs).filter(([, v]) => v !== undefined));
  const dream = span.attrs.dream as { change?: unknown } | undefined;
  return (
    <>
      {typeof dream?.change === "string" ? <UndoDream change={dream.change} /> : null}
      <dl className="kv">
        {rows.map(([k, v]) => (
          <div key={k} style={{ display: "contents" }}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {Object.keys(attrs).length ? (
        <>
          <hr className="rule" />
          <JsonView value={attrs} label="Attributes" />
        </>
      ) : null}
    </>
  );
}

/** A dream change's Undo: puts the note or preference back as it was before the pass. */
function UndoDream({ change }: { change: string }) {
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const undo = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/dream/undo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ change }) });
      const body = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
      setSaid(body?.message ?? body?.error ?? `The undo answered ${res.status}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <p>
      <button className="btn small" disabled={busy || said !== null} onClick={() => void undo()}>
        Undo this change
      </button>
      {said ? <span className="muted"> {said}</span> : null}
    </p>
  );
}

/** A script, a page report or a script's output reads as text, whole; anything else as JSON. */
function TextOrJson({ value, label }: { value: unknown; label: string }) {
  const v = value as Record<string, unknown> | null;
  const texts = v && typeof v === "object" ? (["script", "output", "stdout", "stderr", "text"] as const).filter((k) => typeof v[k] === "string" && (v[k] as string).length > 0) : [];
  if (texts.length === 0) return <JsonView value={value} label={label} />;
  const rest = Object.fromEntries(Object.entries(v!).filter(([k]) => !texts.includes(k as (typeof texts)[number])));
  return (
    <>
      {texts.map((k) => (
        <div key={k}>
          <div className="muted mono" style={{ fontSize: 11, margin: "4px 0 2px" }}>{k}</div>
          <pre className="json" aria-label={`${label} ${k}`}>{v![k] as string}</pre>
        </div>
      ))}
      {Object.keys(rest).length ? <JsonView value={rest} label={label} /> : null}
    </>
  );
}
