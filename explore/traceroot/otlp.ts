// A dependency-free OTLP trace encoder: one span model, written out as OTLP protobuf or OTLP/JSON.
// Covers only the fields TraceRoot reads: resource attributes, spans, attributes, events, status.

export type AttrValue = string | number | boolean | string[];
export type Attrs = Record<string, AttrValue>;
export type SpanEvent = { name: string; timeMs: number; attrs?: Attrs };
export type SpanIn = {
  traceId: string; // 32 hex
  spanId: string; // 16 hex
  parentSpanId?: string;
  name: string;
  kind?: number; // 1 internal, 3 client
  startMs: number;
  endMs: number;
  attrs: Attrs;
  events?: SpanEvent[];
  status?: { code: 0 | 1 | 2; message?: string }; // unset, ok, error
};

// ---------- protobuf writer ----------

const enc = new TextEncoder();

function varint(n: bigint): number[] {
  const out: number[] = [];
  let v = BigInt.asUintN(64, n);
  while (v > 0x7fn) { out.push(Number(v & 0x7fn) | 0x80); v >>= 7n; }
  out.push(Number(v));
  return out;
}
const tag = (field: number, wire: number) => varint(BigInt((field << 3) | wire));
const lenField = (field: number, bytes: number[] | Uint8Array) => [...tag(field, 2), ...varint(BigInt(bytes.length)), ...bytes];
const strField = (field: number, s: string) => lenField(field, enc.encode(s));
const hexField = (field: number, hex: string) => lenField(field, hex.match(/../g)!.map(h => parseInt(h, 16)));
function fixed64(field: number, n: bigint): number[] {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return [...tag(field, 1), ...b];
}
function double(field: number, x: number): number[] {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, x, true);
  return [...tag(field, 1), ...b];
}
const ns = (ms: number) => BigInt(Math.round(ms * 1000)) * 1000n;

function anyValue(v: AttrValue): number[] {
  if (typeof v === 'string') return strField(1, v);
  if (typeof v === 'boolean') return [...tag(2, 0), v ? 1 : 0];
  if (typeof v === 'number') return Number.isInteger(v) ? [...tag(3, 0), ...varint(BigInt(v))] : double(4, v);
  // ArrayValue { repeated AnyValue values = 1 }
  return lenField(5, v.flatMap(x => lenField(1, anyValue(x))));
}
const keyValues = (field: number, attrs: Attrs) =>
  Object.entries(attrs).flatMap(([k, v]) => lenField(field, [...strField(1, k), ...lenField(2, anyValue(v))]));

function spanBytes(s: SpanIn): number[] {
  return [
    ...hexField(1, s.traceId),
    ...hexField(2, s.spanId),
    ...(s.parentSpanId ? hexField(4, s.parentSpanId) : []),
    ...strField(5, s.name),
    ...tag(6, 0), ...varint(BigInt(s.kind ?? 1)),
    ...fixed64(7, ns(s.startMs)),
    ...fixed64(8, ns(s.endMs)),
    ...keyValues(9, s.attrs),
    ...(s.events ?? []).flatMap(e => lenField(11, [...fixed64(1, ns(e.timeMs)), ...strField(2, e.name), ...keyValues(3, e.attrs ?? {})])),
    ...(s.status ? lenField(15, [...(s.status.message ? strField(2, s.status.message) : []), ...tag(3, 0), s.status.code]) : []),
  ];
}

/** ExportTraceServiceRequest as protobuf bytes. */
export function toProtobuf(resource: Attrs, spans: SpanIn[], scope = 'browsy-probe'): Uint8Array {
  const scopeSpans = [...lenField(1, strField(1, scope)), ...spans.flatMap(s => lenField(2, spanBytes(s)))];
  const resourceSpans = [...lenField(1, keyValues(1, resource)), ...lenField(2, scopeSpans)];
  return new Uint8Array(lenField(1, resourceSpans));
}

// ---------- OTLP/JSON (to test whether TraceRoot accepts it) ----------

function jsonValue(v: AttrValue): unknown {
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  return { arrayValue: { values: v.map(jsonValue) } };
}
const jsonAttrs = (a: Attrs) => Object.entries(a).map(([key, v]) => ({ key, value: jsonValue(v) }));

export function toJson(resource: Attrs, spans: SpanIn[], scope = 'browsy-probe') {
  return {
    resourceSpans: [{
      resource: { attributes: jsonAttrs(resource) },
      scopeSpans: [{
        scope: { name: scope },
        spans: spans.map(s => ({
          traceId: s.traceId, spanId: s.spanId, parentSpanId: s.parentSpanId ?? '', name: s.name, kind: s.kind ?? 1,
          startTimeUnixNano: String(ns(s.startMs)), endTimeUnixNano: String(ns(s.endMs)),
          attributes: jsonAttrs(s.attrs),
          events: (s.events ?? []).map(e => ({ timeUnixNano: String(ns(e.timeMs)), name: e.name, attributes: jsonAttrs(e.attrs ?? {}) })),
          status: s.status ?? { code: 0 },
        })),
      }],
    }],
  };
}

export const randHex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
