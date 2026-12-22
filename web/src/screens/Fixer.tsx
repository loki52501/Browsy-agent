import { useState } from "react";
import { Empty, ErrorState, Loading, PageHead, Sheet, Tag } from "../components/ui.tsx";
import { when } from "../lib/format.ts";
import { useLiveReload } from "../lib/live.ts";
import { useLoad } from "../lib/load.ts";
import { panelGet, panelPost } from "../lib/panel.ts";
import { href, Link } from "../lib/router.tsx";

type Flag = { id: string; task: string; site?: string; kind: string; severity: "low" | "medium" | "high"; evidence: string[]; status: "open" | "fixing" | "fixed" | "reported" | "failed" | "dismissed"; at: number };
type RecipeRow = { id: string; name: string; version: number; site: string | null; description: string; status: "draft" | "trial" | "trusted" | "retired"; on: boolean; uses: number; passed: number; fix: string | null };
type FixRow = {
  id: string;
  flag: string;
  kind: "site_note" | "recipe" | "bug_report";
  what: string;
  change: string;
  status: "proposed" | "testing" | "accepted" | "rejected";
  trace: string;
  task: string | null;
  site: string | null;
  at: number | null;
  recipe: RecipeRow | null;
  test: { verdict: string; runs: string[] } | null;
};
type Note = { key: string; site: string; text: string; from?: string; at: number; droppedAt?: number };
type FixerView = { on: boolean; flags: Flag[]; fixes: FixRow[]; recipes: RecipeRow[]; notes: Note[]; dropped: Note[] };

const SEVERITY_TONE = { low: "neutral", medium: "needs", high: "failed" } as const;
const FLAG_TONE = { open: "needs", fixing: "running", fixed: "done", reported: "neutral", failed: "needs", dismissed: "neutral" } as const;
/** A fix's status, in the words of what happened to it. */
const FIX_STATUS = {
  proposed: { label: "proposed", tone: "needs" },
  testing: { label: "testing", tone: "running" },
  accepted: { label: "published", tone: "done" },
  rejected: { label: "failed", tone: "failed" },
} as const;
const FIX_KIND = { site_note: "site note", recipe: "recipe", bug_report: "bug report" } as const;

const traceLink = (id: string) => href(`/monitor/traces/${encodeURIComponent(id)}`);

export function Fixer() {
  const load = useLoad(() => panelGet<FixerView>("/api/watch"), []);
  useLiveReload(load.reload, { pollMs: 15_000 });
  const d = load.data;
  return (
    <>
      <PageHead title="Fixer" sub="Watch and fix: what the monitor flagged in a run, what the fixer changed for it, and the recipes and site notes agents get from it." />
      {load.error && !d ? <ErrorState message={load.error} retry={load.reload} /> : null}
      {!d ? (
        load.error ? null : <Loading rows={8} />
      ) : (
        <div className="stack">
          <div className="notice" role="status">
            Watch and fix is <b>{d.on ? "on" : "off"}</b>.{" "}
            {d.on ? "Each finished request is judged, and each open flag goes to the fixer." : "Set BROWSY_WATCH=on in the env file and restart Browsy to turn it on. The library below is still what agents get."}
          </div>
          <Flags flags={d.flags} on={d.on} />
          <Fixes fixes={d.fixes} />
          <Recipes recipes={d.recipes} onChanged={load.reload} />
          <Notes notes={d.notes} dropped={d.dropped} onChanged={load.reload} />
        </div>
      )}
    </>
  );
}

function Flags({ flags, on }: { flags: Flag[]; on: boolean }) {
  return (
    <Sheet title="Flags" aside={`${flags.length} raised`} flush>
      {flags.length === 0 ? (
        <Empty title="No flags">{on ? "Nothing looked wrong in a run so far." : "The monitor is off, so it raises none."}</Empty>
      ) : (
        <table className="data" aria-label="Flags">
          <thead>
            <tr>
              <th>When</th>
              <th>Kind</th>
              <th>Severity</th>
              <th>Site</th>
              <th>Request</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {flags.map((f) => (
              <tr key={f.id}>
                <td>{when(f.at)}</td>
                <td className="mono">{f.kind.replace(/_/g, " ")}</td>
                <td>
                  <Tag tone={SEVERITY_TONE[f.severity]}>{f.severity}</Tag>
                </td>
                <td className="mono">{f.site ?? <span className="muted">none</span>}</td>
                <td>
                  <Link to={traceLink(f.task)} className="mono">
                    {f.task}
                  </Link>
                </td>
                <td>
                  <Tag tone={FLAG_TONE[f.status]}>{f.status}</Tag>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Sheet>
  );
}

function Fixes({ fixes }: { fixes: FixRow[] }) {
  return (
    <Sheet title="Fixes" aside="each repair is its own trace" flush>
      {fixes.length === 0 ? (
        <Empty title="No fixes yet">The fixer runs on a flag once its request has ended.</Empty>
      ) : (
        <table className="data" aria-label="Fixes">
          <thead>
            <tr>
              <th>When</th>
              <th>Kind</th>
              <th>What went wrong</th>
              <th>Change</th>
              <th>Status</th>
              <th>Recipe test</th>
              <th>Traces</th>
            </tr>
          </thead>
          <tbody>
            {fixes.map((f) => (
              <tr key={f.id}>
                <td>{when(f.at)}</td>
                <td>
                  {FIX_KIND[f.kind]}
                  {f.site ? <div className="mono muted">{f.site}</div> : null}
                </td>
                <td style={{ maxWidth: "32ch" }}>{f.what}</td>
                <td style={{ maxWidth: "32ch" }}>
                  {f.change}
                  {f.recipe ? <div className="mono muted">{f.recipe.id}</div> : null}
                </td>
                <td>
                  <Tag tone={FIX_STATUS[f.status].tone}>{FIX_STATUS[f.status].label}</Tag>
                </td>
                <td>
                  {f.test ? (
                    <>
                      <Tag tone={f.test.verdict === "pass" ? "done" : "failed"}>{f.test.verdict}</Tag>
                      <ol className="muted" style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                        {f.test.runs.map((r, i) => (
                          <li key={i}>{r.replace(/^\d+:\s*/, "")}</li>
                        ))}
                      </ol>
                    </>
                  ) : (
                    <span className="muted">{f.kind === "recipe" ? "not run" : "–"}</span>
                  )}
                </td>
                <td>
                  <Link to={traceLink(f.trace)}>repair</Link>
                  {f.task ? (
                    <>
                      {" · "}
                      <Link to={traceLink(f.task)}>request</Link>
                    </>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Sheet>
  );
}

/** A Remove button that asks first, then says what the panel did. */
function Remove({ what, path, body, onChanged }: { what: string; path: string; body: unknown; onChanged: () => void }) {
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button
        className="btn small ghost"
        disabled={busy}
        onClick={async () => {
          if (!window.confirm(`Take ${what} out? Agents stop getting it; the library keeps a record.`)) return;
          setBusy(true);
          const done = await panelPost(path, body);
          setBusy(false);
          setSaid(done.ok ? null : done.message);
          if (done.ok) onChanged();
        }}
      >
        Remove
      </button>
      {said ? <div style={{ color: "var(--brick)" }}>{said}</div> : null}
    </>
  );
}

function Recipes({ recipes, onChanged }: { recipes: RecipeRow[]; onChanged: () => void }) {
  return (
    <Sheet title="Recipes" aside="steps a worker can replay on a site; Remove retires every version" flush>
      {recipes.length === 0 ? (
        <Empty title="No recipes">The fixer makes one from a run that worked, and publishes it after three test passes.</Empty>
      ) : (
        <table className="data" aria-label="Recipes">
          <thead>
            <tr>
              <th>Site</th>
              <th>Name</th>
              <th>What it does</th>
              <th>Status</th>
              <th className="num">Passed</th>
              <th className="num">Failed</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {recipes.map((r, i) => (
              <tr key={r.id}>
                <td className="mono">{r.site ?? <span className="muted">any</span>}</td>
                <td className="mono">
                  {r.name} <span className="muted">v{r.version}</span>
                </td>
                <td style={{ maxWidth: "40ch" }}>{r.description}</td>
                <td>
                  <Tag tone={r.status === "retired" ? "neutral" : r.on ? "done" : "needs"}>{r.status === "retired" ? "removed" : `${r.status}${r.on ? "" : ", off"}`}</Tag>
                </td>
                <td className="num">{r.passed}</td>
                <td className="num">{r.uses - r.passed}</td>
                <td>{r.status !== "retired" && recipes.findIndex((x) => x.name === r.name) === i ? <Remove what={`the recipe ${r.name}`} path="/api/watch/recipes/remove" body={{ name: r.name }} onChanged={onChanged} /> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Sheet>
  );
}

function Notes({ notes, dropped, onChanged }: { notes: Note[]; dropped: Note[]; onChanged: () => void }) {
  return (
    <Sheet title="Site notes" aside="what an agent on that site is told before it starts" flush>
      {notes.length === 0 ? (
        <Empty title="No site notes">The fixer writes one when a run went wrong for a reason the next agent should know.</Empty>
      ) : (
        <table className="data" aria-label="Site notes">
          <thead>
            <tr>
              <th>Site</th>
              <th>Note</th>
              <th>Added</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {notes.map((n) => (
              <tr key={n.key}>
                <td className="mono">{n.site}</td>
                <td style={{ maxWidth: "60ch" }}>{n.text}</td>
                <td>
                  {when(n.at)}
                  {n.from ? <div className="mono muted">{n.from}</div> : null}
                </td>
                <td>
                  <Remove what={`this note for ${n.site}`} path="/api/watch/notes/remove" body={{ key: n.key }} onChanged={onChanged} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {dropped.length ? (
        <details style={{ padding: "8px 12px" }}>
          <summary className="muted">{dropped.length} note(s) taken out</summary>
          <ul>
            {dropped.map((n) => (
              <li key={`${n.key}-${n.droppedAt}`}>
                <span className="mono">{n.site}</span>: {n.text} <span className="muted">(taken out {when(n.droppedAt)})</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </Sheet>
  );
}
