"""Decode our hand-made OTLP protobuf with the official decoder TraceRoot uses, then run TraceRoot's
own ingest transform (backend/worker/otel_transform.py at commit b274c79036) on it, and print the
trace and span rows it would store. Shows which of our attributes land in which column.

Usage: pyenv/Scripts/python.exe -I verify_transform.py out/<task>.pb [more.pb ...]
Prices come from the repo's standard-model-prices.json instead of Postgres.
"""
import json
import sys
import types
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "ref" / "backend"))

# Stubs for the parts that need a database or network.
sys.modules["psycopg2"] = types.ModuleType("psycopg2")
tk = types.ModuleType("tiktoken")
tk.encoding_for_model = tk.get_encoding = lambda *_: (_ for _ in ()).throw(RuntimeError("tiktoken stubbed"))
sys.modules["tiktoken"] = tk
cfg = types.ModuleType("shared.config")


class AttachmentSettings:  # stand-in; only reached for inline images
    pass


cfg.AttachmentSettings = AttachmentSettings
cfg.settings = types.SimpleNamespace(database_url="stub://", attachments=AttachmentSettings())
sys.modules["shared.config"] = cfg

from shared.otlp import decode_otlp_protobuf  # noqa: E402
from worker.tokens import pricing  # noqa: E402

prices = json.loads((HERE / "ref" / "standard-model-prices.json").read_text(encoding="utf-8"))
pricing._cache = [
    {
        "model_name": m["modelName"],
        "match_pattern": m["matchPattern"],
        "regional_premium": m.get("regionalPremium"),
        "prices": dict(m["prices"]),  # camelCase keys, as pricing._rate reads them
    }
    for m in prices
]

from worker.otel_transform import transform_otel_to_clickhouse  # noqa: E402

KEEP = ("name", "span_kind", "status", "status_message", "error_type", "model_name", "input_tokens",
        "output_tokens", "total_tokens", "cost", "metadata", "user_id", "session_id", "environment",
        "input", "output", "parent_span_id")

for path in sys.argv[1:]:
    data = decode_otlp_protobuf(Path(path).read_bytes())
    traces, spans = transform_otel_to_clickhouse(data, project_id="proj-explore")
    print(f"=== {Path(path).name}: decoded {sum(len(s['spans']) for r in data['resourceSpans'] for s in r['scopeSpans'])} spans")
    for t in traces:
        print("TRACE", json.dumps({k: (str(v) if not isinstance(v, (str, int, float, bool, type(None))) else v) for k, v in t.items()}, ensure_ascii=False)[:1500])
    # Spans in start order as JSONL, the shape the detector worker hands to buildJudgeInput.
    ordered = sorted(spans, key=lambda s: s["span_start_time"])
    Path(path).with_suffix(".spans.jsonl").write_text(
        "\n".join(json.dumps(s, default=str) for s in ordered), encoding="utf-8")
    for s in spans:
        row = {k: s[k] for k in KEEP if k in s}
        for k in ("input", "output", "metadata"):
            if isinstance(row.get(k), str) and len(row[k]) > 160:
                row[k] = row[k][:160] + "..."
        print("SPAN ", json.dumps(row, ensure_ascii=False, default=str))
