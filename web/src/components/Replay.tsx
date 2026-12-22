import { useEffect, useMemo, useRef, useState } from "react";
import type { SpanRecord } from "../api/types.ts";
import { ms } from "../lib/format.ts";

type Meta = { sessionId: string; videoStartMs: number | null; videoDurationMs: number | null };

/** The Notte sessions a trace used, from its spans' attrs.where, in the order they first appear. */
export function browserSessions(spans: SpanRecord[]): string[] {
  const out: string[] = [];
  for (const s of [...spans].sort((a, b) => a.startedAt - b.startedAt)) {
    const where = typeof s.attrs.where === "string" ? s.attrs.where : "";
    const id = where.startsWith("notte:") ? where.slice(6) : null;
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** The steps a browser session took: its tool spans (and replayed recipe steps), oldest first. */
function stepsOf(spans: SpanRecord[], sessionId: string): SpanRecord[] {
  return spans
    .filter((s) => s.attrs.where === `notte:${sessionId}` && (s.kind === "tool" || (s.kind === "engine" && s.name.startsWith("recipe step"))))
    .sort((a, b) => a.startedAt - b.startedAt);
}

function useMeta(sessionId: string, again: unknown): Meta | null | undefined {
  const [meta, setMeta] = useState<Meta | null | undefined>(undefined);
  useEffect(() => {
    let stop = false;
    fetch(`/monitor/api/replays/${encodeURIComponent(sessionId)}/meta`)
      .then((r) => (r.ok ? (r.json() as Promise<Meta>) : null))
      .then((m) => !stop && setMeta(m), () => !stop && setMeta(null));
    return () => {
      stop = true;
    };
  }, [sessionId, again]);
  return meta;
}

/**
 * One browser session's replay video, played in step with its steps: clicking a step jumps the video
 * to that moment, playing highlights the step it is on, and selecting a step elsewhere on the screen jumps too.
 */
export function Replay(props: { sessionId: string; spans: SpanRecord[]; selected: string | null; onSelect: (s: SpanRecord) => void; live: boolean }) {
  const { sessionId, spans, selected, onSelect } = props;
  const steps = useMemo(() => stepsOf(spans, sessionId), [spans, sessionId]);
  const closed = spans.some((s) => s.kind === "engine" && s.name === "close" && s.attrs.where === `notte:${sessionId}` && s.attrs.open !== true);
  const meta = useMeta(sessionId, closed ? spans.length : 0);
  const video = useRef<HTMLVideoElement>(null);
  const [now, setNow] = useState<number | null>(null);
  const start = meta?.videoStartMs ?? null;
  const at = (s: SpanRecord) => (start === null ? 0 : Math.max(0, (s.startedAt - start) / 1000));
  const current = now === null || start === null ? null : [...steps].reverse().find((s) => s.startedAt - start <= now * 1000) ?? null;

  // A step selected on the timeline or a lane jumps the video to it.
  useEffect(() => {
    const step = steps.find((s) => s.spanId === selected);
    if (step && video.current && start !== null) video.current.currentTime = at(step);
  }, [selected, start]);

  return (
    <div className="replay">
      <div className="replay-video">
        {meta ? (
          <video
            ref={video}
            controls
            preload="metadata"
            src={`/monitor/api/replays/${encodeURIComponent(sessionId)}`}
            aria-label={`Replay of browser ${sessionId.slice(0, 8)}`}
            onTimeUpdate={(e) => setNow(e.currentTarget.currentTime)}
          />
        ) : !closed && meta !== undefined ? (
          <LiveView sessionId={sessionId} />
        ) : (
          <div className="state">
            <h3>{meta === undefined ? "Looking for the replay…" : "The replay is not saved yet"}</h3>
            <p className="muted">Notte has the video ready about 30 seconds after the browser closes; it shows here then.</p>
          </div>
        )}
      </div>
      <ol className="replay-steps" aria-label={`Steps of browser ${sessionId.slice(0, 8)}`}>
        {steps.map((s) => (
          <li key={s.spanId}>
            <button
              type="button"
              className="replay-step"
              aria-current={current?.spanId === s.spanId ? "step" : undefined}
              aria-pressed={selected === s.spanId}
              onClick={() => {
                onSelect(s);
                if (video.current && start !== null) {
                  video.current.currentTime = at(s);
                  void video.current.play().catch(() => undefined);
                }
              }}
            >
              <span className="mono muted">{start === null ? "" : `${at(s).toFixed(1)} s`}</span>
              <span className="mono">{typeof s.attrs.label === "string" ? s.attrs.label : typeof s.attrs.does === "string" ? s.attrs.does : s.name}</span>
              <span className="muted mono">{ms(s.durationMs)}</span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

/**
 * The browser's page live, while it is open: pictures the service takes over its own connection to
 * the browser (a CDP screencast) and passes on. View only: nothing here reaches the browser.
 */
function LiveView({ sessionId }: { sessionId: string }) {
  const [frame, setFrame] = useState<{ jpeg: string; at: number } | null>(null);
  const [ended, setEnded] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => {
    const source = new EventSource(`/monitor/api/browsers/${encodeURIComponent(sessionId)}/live`);
    source.onmessage = (m) => {
      let event: { type?: string; jpeg?: string; at?: number } | null = null;
      try {
        event = JSON.parse(m.data);
      } catch {
        return;
      }
      if (event?.type === "frame" && typeof event.jpeg === "string") setFrame({ jpeg: event.jpeg, at: event.at ?? Date.now() });
      if (event?.type === "closed") {
        setEnded(true);
        source.close();
      }
    };
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => {
      source.close();
      clearInterval(t);
    };
  }, [sessionId]);
  if (ended && !frame)
    return (
      <div className="state">
        <h3>The browser is not open here</h3>
        <p className="muted">It closed, or it runs in another process. Its replay is saved when it closes.</p>
      </div>
    );
  return (
    <figure className="live-view" aria-label={`Live view of browser ${sessionId.slice(0, 8)}`}>
      {frame ? <img src={`data:image/jpeg;base64,${frame.jpeg}`} alt={`The page in browser ${sessionId.slice(0, 8)}, live`} /> : <div className="state"><p className="muted">Waiting for the first picture…</p></div>}
      <figcaption>
        <span className="live-view-dot" aria-hidden="true" /> {ended ? "closed" : "live"}, view only{frame ? `, updated ${Math.max(0, Math.round((Date.now() - frame.at) / 1000))} s ago` : ""}
      </figcaption>
    </figure>
  );
}
