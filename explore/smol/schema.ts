// Print compact request/response schemas for chosen routes from the service-generated openapi.json.
// usage: node explore/smol/schema.ts "POST /v1/machines" "GET /v1/machines/{id}" ...
import { readFileSync } from "node:fs";

const spec = JSON.parse(readFileSync(new URL("./raw/openapi.json", import.meta.url), "utf8"));
const seen = new Set<string>();

function ref(r: string) { return spec.components.schemas[r.split("/").pop()!]; }

function compact(s: any, depth: number): any {
  if (!s) return "?";
  if (s.$ref) {
    const name = s.$ref.split("/").pop();
    if (depth > 4 || seen.has(name)) return `<${name}>`;
    seen.add(name);
    const out = compact(ref(s.$ref), depth);
    seen.delete(name);
    return out;
  }
  for (const k of ["oneOf", "anyOf", "allOf"]) if (s[k]) {
    const parts = s[k].map((x: any) => compact(x, depth + 1)).filter((x: any) => x !== "null");
    return parts.length === 1 ? parts[0] : { [k]: parts };
  }
  if (s.enum) return s.enum.join("|");
  const t = Array.isArray(s.type) ? s.type.filter((x: string) => x !== "null").join("|") : s.type;
  if (t === "array") return [compact(s.items, depth + 1)];
  if (t === "object" || s.properties) {
    const o: Record<string, any> = {};
    const req = new Set(s.required ?? []);
    for (const [k, v] of Object.entries<any>(s.properties ?? {})) {
      const c = compact(v, depth + 1);
      const note = [v.description ? v.description.split(/(?<=\.)\s/)[0].slice(0, 140) : "", v.maximum !== undefined ? `max ${v.maximum}` : "", v.minimum !== undefined ? `min ${v.minimum}` : ""].filter(Boolean).join("; ");
      o[(req.has(k) ? "" : "?") + k] = typeof c === "string" && note ? `${c}  // ${note}` : c;
    }
    if (s.additionalProperties && typeof s.additionalProperties === "object") o["[key]"] = compact(s.additionalProperties, depth + 1);
    return o;
  }
  return (t ?? "any") + (s.format ? `(${s.format})` : "");
}

for (const arg of process.argv.slice(2)) {
  const [method, path] = arg.split(" ");
  const op = spec.paths[path]?.[method.toLowerCase()];
  if (!op) { console.log(`## ${arg}: not in spec\n`); continue; }
  console.log(`## ${arg} — ${op.summary ?? ""}`);
  const params = (op.parameters ?? []).map((p: any) => `${p.in}:${p.name}${p.required ? "" : "?"}`);
  if (params.length) console.log("params:", params.join(", "));
  const rb = op.requestBody?.content;
  if (rb) for (const [ct, c] of Object.entries<any>(rb)) console.log(`request ${ct}:`, JSON.stringify(compact(c.schema, 0), null, 1));
  for (const [code, r] of Object.entries<any>(op.responses ?? {})) {
    const c = r.content && Object.entries<any>(r.content)[0];
    if (!c) { console.log(`${code}: ${r.description ?? ""}`); continue; }
    if (code.startsWith("2")) console.log(`${code} ${c[0]}:`, JSON.stringify(compact(c[1].schema, 0), null, 1));
    else console.log(`${code}: ${r.description ?? ""}`);
  }
  console.log();
}
