import { useState } from "react";
import { Empty, ErrorState, Loading, Metrics, PageHead, Sheet, Tag } from "../components/ui.tsx";
import { when } from "../lib/format.ts";
import { useLiveReload } from "../lib/live.ts";
import { useLoad } from "../lib/load.ts";
import { panelGet, panelPost } from "../lib/panel.ts";
import { href, Link } from "../lib/router.tsx";

type Target = { note: string } | { preference: string };
type Change = { id: string; trace: string; chatId: number; target: Target; before: unknown; after: string | null; why: string; from: { session: string; item: number }[]; at: number; undoneAt?: number };
type Pass = { trace: string | null; chatId: number; at: number; outcome: "done" | "stopped" | "failed"; error?: string; changes: Change[] };
type Status = { running: boolean; lastRunAt: number | null; lastActive: number; nextAt: number | null; waitingFor: "tasks" | "activity" | null };
type DreamView = { on: boolean; idleMinutes: number; model: string; status: Status | null; passes: Pass[] };

const OUTCOME_TONE = { done: "done", stopped: "needs", failed: "failed" } as const;
const nameOf = (t: Target) => ("note" in t ? `note ${t.note}` : `preference ${t.preference}`);
const shown = (v: unknown) => (v === null || v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v));

function nextText(s: Status | null, on: boolean): string {
  if (!on || !s) return "–";
  if (s.running) return "running now";
  if (s.waitingFor === "tasks") return "after the open requests end";
  if (s.waitingFor === "activity") return "after the next message, then the idle wait";
  return when(s.nextAt);
}

export function Dream() {
  const load = useLoad(() => panelGet<DreamView>("/api/dream"), []);
  useLiveReload(load.reload, { pollMs: 15_000 });
  const d = load.data;
  return (
    <>
      <PageHead title="Dream" sub="While Browsy is idle, the dream job reads each person's new history and keeps what lasts about them as notes and preferences. Every change can be undone." />
      {load.error && !d ? <ErrorState message={load.error} retry={load.reload} /> : null}
      {!d ? (
        load.error ? null : <Loading rows={6} />
      ) : (
        <div className="stack">
          {!d.on ? (
            <div className="notice" role="status">
              The dream job is <b>off</b>. Set BROWSY_DREAM=on in the env file and restart Browsy to turn it on.
            </div>
          ) : null}
          <Metrics
            items={[
              { label: "Dream job", value: d.on ? (d.status?.running ? "running" : "on") : "off" },
              { label: "Idle wait", value: `${d.idleMinutes} min`, sub: "with no request open" },
              { label: "Model", value: <span className="mono" style={{ fontSize: 13 }}>{d.model}</span> },
              { label: "Last ran", value: when(d.status?.lastRunAt ?? null), sub: d.status?.lastRunAt ? undefined : "not since the restart" },
              { label: "Next run", value: nextText(d.status, d.on) },
            ]}
          />
          <Sheet title="Passes" aside="newest first; one pass per person per run" flush>
            {d.passes.length === 0 ? (
              <Empty title="No passes yet">{d.on ? "A pass runs once Browsy has been idle long enough." : "The dream job is off."}</Empty>
            ) : (
              d.passes.map((p) => <PassRow key={p.trace ?? `${p.chatId}-${p.at}`} pass={p} onChanged={load.reload} />)
            )}
          </Sheet>
        </div>
      )}
    </>
  );
}

function PassRow({ pass, onChanged }: { pass: Pass; onChanged: () => void }) {
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const open = pass.changes.filter((c) => c.undoneAt === undefined);
  return (
    <div style={{ padding: "10px 12px", borderTop: "1px solid var(--line, #0001)" }}>
      <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
        <b>chat {pass.chatId}</b>
        <span className="muted">{when(pass.at)}</span>
        <Tag tone={OUTCOME_TONE[pass.outcome]}>{pass.outcome}</Tag>
        <span className="muted">{pass.changes.length} change(s)</span>
        {pass.trace ? (
          <Link to={href(`/monitor/traces/${encodeURIComponent(pass.trace)}`)} className="mono">
            {pass.trace}
          </Link>
        ) : null}
        {pass.trace && open.length > 0 ? (
          <button
            className="btn small"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const done = await panelPost("/api/dream/undo-pass", { trace: pass.trace });
              setBusy(false);
              setSaid(done.message);
              onChanged();
            }}
          >
            Undo this pass
          </button>
        ) : null}
      </div>
      {pass.error ? <p style={{ color: "var(--brick)", margin: "4px 0" }}>{pass.error}</p> : null}
      {said ? <p className="muted" style={{ margin: "4px 0", whiteSpace: "pre-line" }}>{said}</p> : null}
      {pass.changes.length ? (
        <table className="data" aria-label={`Changes of ${pass.trace ?? "the pass"}`} style={{ marginTop: 6 }}>
          <thead>
            <tr>
              <th>What</th>
              <th>Before</th>
              <th>After</th>
              <th>Why</th>
              <th>From</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {pass.changes.map((c) => (
              <ChangeRow key={c.id} change={c} onChanged={onChanged} />
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}

function ChangeRow({ change: c, onChanged }: { change: Change; onChanged: () => void }) {
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const before = shown(c.before);
  const after = shown(c.after);
  return (
    <tr>
      <td className="mono">{nameOf(c.target)}</td>
      <td style={{ maxWidth: "30ch" }}>{before ?? <span className="muted">absent</span>}</td>
      <td style={{ maxWidth: "30ch" }}>{after ?? <span className="muted">forgotten</span>}</td>
      <td style={{ maxWidth: "30ch" }}>{c.why}</td>
      <td className="mono muted">{c.from.map((f) => `${f.session}#${f.item}`).join(", ") || "–"}</td>
      <td>
        {c.undoneAt !== undefined ? (
          <Tag tone="neutral">undone {when(c.undoneAt)}</Tag>
        ) : (
          <button
            className="btn small ghost"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const done = await panelPost("/api/dream/undo", { change: c.id });
              setBusy(false);
              setSaid(done.ok ? null : done.message);
              onChanged();
            }}
          >
            Undo this change
          </button>
        )}
        {said ? <div style={{ color: "var(--brick)" }}>{said}</div> : null}
      </td>
    </tr>
  );
}
