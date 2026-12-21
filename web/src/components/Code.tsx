/** JSON in the mono voice, with a light highlight. */
import type { ReactNode } from "react";

function jsonTokens(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b|\b(true|false|null)\b/g;
  let last = 0;
  let k = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(<span key={k++} className={m[2] ? "k" : "s"}>{m[1]}</span>, m[2] ?? "");
    else if (m[3]) out.push(<span key={k++} className="n">{m[3]}</span>);
    else out.push(<span key={k++} className="b">{m[4]}</span>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function JsonView({ value, label }: { value: unknown; label?: string }) {
  if (typeof value === "string") return <pre className="json" aria-label={label}>{value}</pre>;
  const text = JSON.stringify(value, null, 2) ?? "null";
  return (
    <pre className="json" aria-label={label}>
      {text.length > 60_000 ? text.slice(0, 60_000) + "\n… (cut for display)" : jsonTokens(text)}
    </pre>
  );
}
