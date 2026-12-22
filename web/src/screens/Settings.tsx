import { useEffect, useState } from "react";
import { PageHead, Sheet, Tag } from "../components/ui.tsx";
import { when } from "../lib/format.ts";
import { useLoad } from "../lib/load.ts";

type Kind = "openai" | "anthropic";
type EndpointView = { name: string; kind: Kind; baseUrl: string | null; hasKey: boolean; keyEnds: string | null; keySetAt: number | null };
type Choice = { endpoint: string; model: string };
type SettingsView = { endpoints: EndpointView[]; roles: Record<string, Choice>; pending: { name: string; kind: Kind; what: string; expiresAt: number } | null; owner: boolean };

const ROLE_TEXT: Record<string, string> = {
  lead: "Every agent of a request: the orchestrator, subordinates and workers.",
  judge: "Checks each answer, splits and names your messages, and runs the fixer when watching is on.",
};

async function settings(): Promise<SettingsView> {
  const res = await fetch("/api/settings");
  const body = (await res.json()) as SettingsView & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `/api/settings answered ${res.status}`);
  return body;
}
async function post(path: string, body: unknown): Promise<string | null> {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (res.ok) return null;
  return ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${path} answered ${res.status}`;
}

export function Settings() {
  const load = useLoad(settings, []);
  const d = load.data;
  // While a change waits for your yes, look again every few seconds to see it applied or dropped.
  useEffect(() => {
    if (!d?.pending) return;
    const t = setInterval(load.reload, 3000);
    return () => clearInterval(t);
  }, [d?.pending, load.reload]);
  return (
    <>
      <PageHead title="Settings" sub="Model endpoints, their keys, and which model each role uses. This panel has no sign-in, so a key is write-only and a key or address change waits for your yes in Telegram." />
      {load.error ? <p style={{ color: "var(--brick)" }}>{load.error}</p> : null}
      {!d ? (
        <p className="muted">Loading…</p>
      ) : (
        <div className="stack">
          {d.pending ? (
            <div className="notice" role="status">
              <b>Waiting for your yes in Telegram:</b> {d.pending.kind === "openai" ? "OpenAI" : "Anthropic"} {d.pending.what} ({d.pending.name}). Reply yes there to apply it, or no to drop it. It is dropped at {when(d.pending.expiresAt)} if you do not answer.
            </div>
          ) : null}
          <Roles view={d} onChanged={load.reload} />
          <Endpoints view={d} onChanged={load.reload} />
        </div>
      )}
    </>
  );
}

function Roles({ view, onChanged }: { view: SettingsView; onChanged: () => void }) {
  return (
    <Sheet title="Model per role" aside="applies live: the next request uses it, with no confirmation">
      <div className="settings-roles" role="table" aria-label="Model per role">
        {Object.entries(view.roles).map(([role, choice]) => (
          <RoleRow key={`${role}-${choice.endpoint}-${choice.model}`} role={role} choice={choice} endpoints={view.endpoints} onChanged={onChanged} />
        ))}
      </div>
      <p className="muted" style={{ marginTop: 8 }}>The tool job's Claude Code model is set by BROWSY_TOOL_MODEL in the env file; it is not a role here.</p>
    </Sheet>
  );
}

function RoleRow({ role, choice, endpoints, onChanged }: { role: string; choice: Choice; endpoints: EndpointView[]; onChanged: () => void }) {
  const [endpoint, setEndpoint] = useState(choice.endpoint);
  const [model, setModel] = useState(choice.model);
  const [error, setError] = useState<string | null>(null);
  const changed = endpoint !== choice.endpoint || model.trim() !== choice.model;
  return (
    <div className="settings-row" role="row">
      <div role="cell">
        <b className="mono">{role}</b>
        <div className="muted">{ROLE_TEXT[role] ?? ""}</div>
      </div>
      <div role="cell" className="settings-inputs">
        <select className="select" aria-label={`${role} endpoint`} value={endpoint} onChange={(e) => setEndpoint(e.target.value)}>
          {endpoints.map((e) => (
            <option key={e.name} value={e.name}>
              {e.name}
            </option>
          ))}
        </select>
        <input className="input mono" aria-label={`${role} model`} value={model} onChange={(e) => setModel(e.target.value)} spellCheck={false} />
        <button
          className="btn small"
          disabled={!changed || !model.trim()}
          onClick={async () => {
            setError(await post("/api/models", { role, endpoint, model: model.trim() }));
            onChanged();
          }}
        >
          Use
        </button>
        {error ? <span style={{ color: "var(--brick)" }}>{error}</span> : null}
      </div>
    </div>
  );
}

function Endpoints({ view, onChanged }: { view: SettingsView; onChanged: () => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <Sheet title="Model endpoints" aside="a key or address change applies live after your yes in Telegram">
      <table className="data" aria-label="Model endpoints">
        <thead>
          <tr>
            <th>Name</th>
            <th>Kind</th>
            <th>Base address</th>
            <th>Key</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {view.endpoints.map((e) => (
            <tr key={e.name}>
              <td className="mono">{e.name}</td>
              <td>{e.kind === "openai" ? "OpenAI" : "Anthropic"}</td>
              <td className="mono">{e.baseUrl ?? <span className="muted">default</span>}</td>
              <td>
                {e.hasKey ? (
                  <>
                    set, ending <span className="mono">{e.keyEnds ?? "····"}</span>{" "}
                    <span className="muted">{e.keySetAt ? `on ${when(e.keySetAt)}` : "(from the env file)"}</span>
                  </>
                ) : (
                  <Tag tone="failed">no key</Tag>
                )}
              </td>
              <td>
                <button className="btn small ghost" onClick={() => setEditing(editing === e.name ? null : e.name)}>
                  {editing === e.name ? "Close" : "Change"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {editing ? (
        <EndpointForm key={editing} base={view.endpoints.find((e) => e.name === editing) ?? null} owner={view.owner} onDone={() => (setEditing(null), onChanged())} />
      ) : (
        <button className="btn small" style={{ marginTop: 10 }} onClick={() => setEditing("+new")}>
          Add an endpoint
        </button>
      )}
    </Sheet>
  );
}

function EndpointForm({ base, owner, onDone }: { base: EndpointView | null; owner: boolean; onDone: () => void }) {
  const [name, setName] = useState(base?.name ?? "");
  const [kind, setKind] = useState<Kind>(base?.kind ?? "openai");
  const [baseUrl, setBaseUrl] = useState(base?.baseUrl ?? "");
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="settings-form"
      aria-label={base ? `Change ${base.name}` : "Add an endpoint"}
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        const err = await post("/api/settings/endpoints", { name: name.trim(), kind, baseUrl: baseUrl.trim() || null, ...(key.trim() ? { key: key.trim() } : {}) });
        setBusy(false);
        setKey("");
        if (err) setError(err);
        else onDone();
      }}
    >
      <label>
        Name
        <input className="input mono" value={name} disabled={base !== null} onChange={(e) => setName(e.target.value)} placeholder="openai" spellCheck={false} />
      </label>
      <label>
        Kind
        <select className="select" value={kind} disabled={base !== null} onChange={(e) => setKind(e.target.value as Kind)}>
          <option value="openai">OpenAI (and OpenAI-compatible)</option>
          <option value="anthropic">Anthropic</option>
        </select>
      </label>
      <label>
        Base address
        <input className="input mono" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={kind === "anthropic" ? "default: https://api.anthropic.com" : "default: https://api.openai.com/v1"} spellCheck={false} />
      </label>
      <label>
        {base?.hasKey ? "New key (leave empty to keep the one set)" : "Key"}
        <input className="input mono" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} spellCheck={false} />
      </label>
      <div className="settings-inputs">
        <button className="btn small primary" type="submit" disabled={busy || !owner}>
          Ask me in Telegram
        </button>
        {!owner ? <span className="muted">No Telegram chat is allowed, so nothing can be confirmed.</span> : <span className="muted">It applies only after your yes there.</span>}
      </div>
      {error ? <p style={{ color: "var(--brick)", margin: 0 }}>{error}</p> : null}
    </form>
  );
}
