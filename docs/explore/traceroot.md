# TraceRoot, explored

Goal: find out what TraceRoot really accepts, stores and returns, so Browsy's data model can be built on what it does. TraceRoot would hold the record of every run and supply the "this run went wrong" signals for a background learning agent.

## How this was done

There were two passes.

1. **Source pass.** The first key was rejected, so I read TraceRoot's open-source code (github.com/traceroot-ai/traceroot, commit `b274c79036`, 2026-12-20) and ran parts of it locally:
   - the official OTLP decoder
   - the ingest transform `backend/worker/otel_transform.py`, with its price table
   - the detector's `buildJudgeInput`
2. **Cloud pass**, on 2026-12-21, with the operator's new key. Project `browsy`, workspace `browser_ag`, key scope `ingest`. I sent four fake traces by plain HTTP protobuf, read them back, and probed what the key may write.

Labels used below:
- **measured**: observed on TraceRoot Cloud.
- **ran**: executed locally with TraceRoot's code.
- **source**: read in TraceRoot's code.
- **spec**: from the OpenAPI document.
- **docs**: from the docs only.

All data sent was invented. The key is masked in every output (`tr-****`), and a scan found no copy of it in any file.

### Where the cloud differed from the source reading

1. **Session and user can be lost.** The source looked as if the user and session ids collect from any span. On the cloud, a trace sent children first (carrying `session.id` and `user.id`) and the root later (without them) ends with **session and user null**. Its session disappeared from `/sessions` (404). The root's batch rewrites the trace row (measured). The source merge only works inside one batch.
2. **Filter operators are words, not symbols.** Trace-list filters use `eq` / `contains` / `in` / `gte`..., not the `=` that the detector docs use. `op:"="` gets `400 {"detail":"operator '=' not allowed for field 'metadata'"}` (measured).
3. **Metadata comes back in two forms.**
   - In SQL, `metadata` is the one-level `Map(String,String)`. Numbers and booleans come back as strings (`"browsy_step":"1"`, `"mutating":"true"`), and nested values as JSON text.
   - In `GET /traces/{id}?fields=full` it is the raw JSON blob, which keeps its types (measured).
4. **SQL allows few functions.** It rejects text functions such as `positionCaseInsensitive` with `400 {"detail":"Function is not in the allowed list"}`. SQL has its own rate limit of 20 a minute (measured, `x-ratelimit-limit: 20`).

Everything else predicted from the source held on the cloud. Details are in each section.

## How to rerun

Everything is in `F:\browsy_agent_1\explore\traceroot\`. `calls.log` holds every request and response, masked.

| Script | What it does |
|---|---|
| `01-whoami.ts` | Calls whoami and every read route |
| `02-ingest-auth.ts` | Ingest as protobuf, as JSON, and with a bad key |
| `03-send-and-read.ts [--dry]` | Builds the normal and looping fake tasks, sends them and polls until readable. Without `--dry` it also searches by session. |
| `06-cloud-checks.ts` | Filters, read shapes, sessions, SQL, findings, and the write attempts |
| `07-cloud-edge.ts` | Cost cases, a children-first trace, trace metadata on a child only, resending a span |
| `08-recheck.ts` | Re-reads the children-first trace later |
| `pyenv/Scripts/python.exe -I verify_transform.py out/X.pb` | Runs TraceRoot's ingest transform locally |
| `node judge/render.ts out/X.spans.jsonl` | Renders the text a detector's judge sees |

## 1. Ingest

**Endpoint** (measured):

```
POST https://app.traceroot.ai/api/v1/public/traces
Authorization: Bearer tr-****
Content-Type: application/x-protobuf      (exactly this; OTLP/JSON -> 415, source)
Content-Encoding: gzip                    (optional)
body: OTLP ExportTraceServiceRequest, protobuf
200 {"status":"ok","file_key":"events/ingest/<project_id>/2026/12/21/05/<uuid>.pb"}
headers: x-ratelimit-limit: 1000, x-ratelimit-remaining: 999
```

- **No SDK needed.** The 110-line dependency-free encoder `otlp.ts` was accepted as is (measured).
- **Ingest latency** (measured): 609 ms on the first call, then 161 ms.
- **Payload size** (measured): 4486 B and 4293 B for the two 8-span fake tasks, about 550 B a span with short texts.
- **Limits** (spec): 16 MiB as sent, 32 MiB unzipped. Free over its event cap gives `402`.
- **A 200 means stored, not decoded.** Decoding is asynchronous (source). In practice both traces decoded within about a second (section 2).

**Attribute names that make spans show properly.** Each was measured on the stored row.

| What | Attribute | Notes |
|---|---|---|
| span kind | `openinference.span.kind` = `AGENT` / `LLM` / `TOOL` / `CHAIN` | Stored as `span_kind` AGENT / LLM / TOOL / SPAN. `traceroot.span.type` overrides it. |
| model | `llm.model_name` | Or `gen_ai.request.model` (source) |
| tokens | `llm.token_count.prompt`, `.completion`, `.prompt_details.cache_read` / `.cache_write` | Stored as `input_tokens`, `output_tokens`, `total_tokens`, `usage_details.cache_read_tokens` |
| cache convention | `traceroot.llm.usage.input_is_net` = true | For Anthropic net counts |
| reported cost | `llm.cost.total` (USD) | Our number wins, on LLM and tool spans |
| input / output | `input.value`, `output.value` | The root span's become the trace input and output |
| tool name | `tool.name` | **Replaces the span name**: `browser.click` is stored as `click` |
| user / session | `user.id`, `session.id` | See section 3 for the cross-batch loss |
| environment | `traceroot.environment` | Column and filter (`filter-values/environment` returned `explore: 2`) |
| span metadata | `traceroot.span.metadata` = JSON object string | |
| trace metadata | `traceroot.trace.metadata` = JSON object string | **Root span only** |
| error | OTel status 2 plus `message`, and an `exception` event with `exception.type` | Stored as `status:"ERROR"`, `status_message`, `error_type:"ElementNotFound"`. The trace gets `error_count:1`. |

**What ingest drops.** All of these were predicted from the source and confirmed on the cloud: the marker string is nowhere in the full readback or the export.
- Resource attributes (`service.name`, `browsy.resource_marker`).
- Span events other than `exception` (the `browsy.anomaly` event on the root).
- Tags (`traceroot.trace.tags`, `traceroot.span.tags`).
- Loose attributes on a span that also sets `traceroot.span.metadata` (`browsy.unknown_attr`).
- `traceroot.trace.metadata` set on a child span. It was null before and after the root arrived.

**Kept as metadata.** Loose attributes on a span *without* `traceroot.span.metadata`. The Notte span kept `notte.session_id` and `browsy.task_id`.

**Resending a span** with the same span id but a new name and output replaces it (measured). The span count stayed at 3 and the output changed. The new name was again overridden by `tool.name`.

## 2. Read-back

**Time until a trace is readable** (measured). Each value is from the POST returning 200 to `GET /traces/{id}?fields=full` returning every span:

| Trace | Time |
|---|---|
| Normal task, 8 spans | 1153 ms, first poll |
| Looping task | 2693 ms, second poll |
| Cost cases | 546 ms |
| Children-only batch | 2027 ms |
| Root added later | 513 ms |

So expect a trace to be readable within about 3 s.

**Get one trace by our task id.** Derive the trace id: `traceIdFor(taskId) = sha256(taskId)[0:32]`. `GET /traces/<derived id>` returned the trace (measured). No lookup table is needed.

**Shapes** (measured; samples in `out/*.readback.json`, `readback-skeleton.json`, `readback-export.json`):

- `GET /traces/{id}` (skeleton) returns:
  - `{trace_id, project_id, name, trace_start_time, user_id, session_id, git_ref, git_repo, input, output, metadata (JSON string), spans[], trace_url}`.
  - Each span is `{span_id, trace_id, parent_span_id, name, span_kind, span_start_time, span_end_time, status, status_message, error_type, model_name, cost, input_tokens, output_tokens, total_tokens, usage_details{cache_read_tokens, cache_write_tokens, reasoning_tokens}, cost_details{input_uncached_cost, cache_read_cost, cache_write_cost, output_cost}, git_source_*, input, output, metadata}`.
  - `input`, `output` and `metadata` are **null unless `?fields=full`**.
- `GET /traces/{id}/export` returns `{manifest{trace_id, project_id, bundle_version:"v1", files[...]}, trace, spans, git_context{git_repo, git_ref, sources[]}}`.
- `GET /traces?limit&filters&search_query&user_id&name&start_after&end_before` returns:
  - `{data:[{trace_id, name, trace_start_time, user_id, session_id, span_count, duration_ms, error_count, input, output, total_input_tokens, total_output_tokens, total_cost, metadata_map{}, trace_url}], meta{page, limit, total}}`.
  - `metadata_map` is the root's trace metadata only.

**Filters** (measured). `filters` is a JSON array of `{field, op, value, key?}`:
- `{"field":"metadata","key":"task_id","op":"eq","value":"task-...-a"}` found exactly trace a.
- `{"field":"metadata","key":"site","op":"contains","value":"shop.example"}` found trace b.
- `{"field":"metadata","key":"effect","op":"eq","value":"none"}` found **both** traces. It matches **span** metadata too (trace a's failed click and trace b's no-op clicks).
- `{"field":"errors","op":"gte","value":1}` found trace a.
- `search_query=<session id>` and `user_id=` work.
- Fields (source): trace_id, signal_id, model_name, environment, span_kind, status, error_type, name, cost, total_tokens, duration_ms, errors, metadata.

**SQL** (measured):
- Request: `POST /sql {query, parameters:{a:"..."}}`, with `{a:String}` placeholders.
- Response: `{columns:[{name,type}], rows:[[...]], row_count, truncated, elapsed_ms}`. elapsed_ms was 153 to 174 ms server-side, 268 to 1241 ms round trip.
- Example: `SELECT name, metadata['effect'], metadata['browsy_step'] FROM spans WHERE trace_id={b:String}` returned the loop as `click none 2 / click none 4 / click none 6`.

**Rate limits for this key** (measured headers): reads 60/min, ingest 1000/min, SQL 20/min. These are the Free plan rows.

**Consequence.** TraceRoot is fast enough for the learning agent to read from after a task. But 60 reads a minute and 15-day retention (Free) mean our own log stays the source of truth.

## 3. Sessions, users, tags, metadata

- **Session** (measured).
  - `GET /sessions` returns `{data:[{session_id, trace_count, user_ids[], first_trace_time, last_trace_time, duration_ms, total_input_tokens, total_output_tokens, total_cost, input, output}], meta}`.
  - `GET /sessions/{id}` returns `{session_id, traces:[{trace_id, name, trace_start_time, user_id, input, output, duration_ms, status:"error"|...}], user_ids[], trace_count, first_trace_time, last_trace_time, duration_ms, total_input_tokens, total_output_tokens, total_cost}`.
  - A session id with a colon (`tg-chat-fake-2002:thread-31`) works URL-encoded.
- **User.** `user_id=` filter on the trace list (measured).
- **Cross-batch loss** (measured, an overturned prediction).
  - Children sent first with `session.id` and `user.id`: the partial trace showed the session.
  - After the root (without them) arrived: `session_id:null`, `user_id:null`, and `/sessions/<id>` returned 404 thirty seconds later.
  - So **put `user.id` and `session.id` on the root span**. Every span is safest.
- **Website or task.** Use metadata (`site`, `task_id`). Both trace and span metadata are filterable (measured).
- **Tags are not stored** (measured).
- **Environment** has its own column and filter (measured).

## 4. Detectors

- **Existing state** (measured): `GET /detectors` returned `{data:[], meta{total:0}}` and `GET /detectors/findings` returned `{data:[], ...}`. `GET /detectors/traces/{id}/finding` gives `404 {"detail":"Finding not found"}`. `GET /signals` is empty.
  - The project has **no detectors, so nothing judged our traces.** No default detector exists.
- **Creating one with the API key is refused** (measured): `POST /detectors` returns `403 {"detail":"this operation requires a user login; API keys are project-scoped"}`. `POST /loops` gives the same 403.
  - Detectors can only be made in the web console (Detectors, New Detector, or the traceroot Agent), or by a signed-in user through the CLI.
- **What a detector is** (docs, source).
  - An LLM judge prompt that answers yes or no per trace. A yes is a finding, and findings group into signals.
  - Templates: failure, hallucination, logic error, task completion, safety, blank.
  - It can be pre-filtered by environment, model, cost, tokens, duration, errors or metadata. Sampling is 0 to 100%.
  - There is no code-rule detector.
  - It is triggered **once per trace by the batch that carries the root span**, then waits about a minute for the trace to go quiet. Resending never re-judges.
  - Free has 100 detector runs in total.
- **What the judge reads** (ran, `judge/render.ts` on the looping task).
  - One block per span: `[5] click · TOOL · OK · 720ms · parent [1]`, then input, output and every metadata key (`metadata effect: none`, `metadata target: e9 button "Show more"`).
  - The whole text is capped at 150k chars.
  - Our `effect` and `target` metadata are what let a judge see a no-op loop.
- **Getting findings back.**
  - Poll `GET /detectors/findings?start_after=` (works with the key, measured empty) or `GET /signals/{id}` (`recent_hits:[{trace_id, finding_id}]`).
  - The signal webhook is console-only setup. Its digest carries **no trace ids or finding ids** (docs), so per-run signals come from polling.
- **Finding shape.** Spec only, since none was produced: `{finding_id, trace_id, summary, timestamp, detectors[], results:[{detector_id, detector_name, summary, identified, data:<output_schema>, signal_id}], rca}`.

## 5. TraceRoot's own agent and automation

Docs and spec. None was used, as instructed.

- **traceroot Agent** (web console). Chat over traces, RCA of signals, and fix PRs. RCA and PRs need the GitHub App.
- **What an API key can reach.** It can only read RCA results (on findings and signals).
- **Loops** are scheduled agents with our own instructions. Creating, editing and running them gives `403` with the key (measured).
  - `GET /loops` returned `capacity:{used:0, max:5}` (measured). The project may hold 5 loops.
  - Loops and the Agent spend their own Free quotas: 30 loop runs, 30 chat runs and 30 RCA runs in total.

## 6. Scores, feedback, our own verdicts

- **Production labels** (measured).
  - `POST /labels {trace_id, author_id, value, idempotency_key}` with the key returned **`404 {"detail":"Project label not found"}`**. The route takes the key, but the label must first be created by a person in the console.
  - `GET /labels?trace_id=` returns `{data:[], next_cursor:null}`.
  - Once a label exists, a POST returns `{id}`, and the feed returns `{id, trace_id, span_id, value, source:"sdk"|"human", create_time}` (spec). It holds a name only: no number, no comment.
- **Scores.** `GET /evaluations` returns `{evaluations:[], next_cursor:null}` (measured). Scores belong to offline dataset runs, not production traces.
- **Alternative.** Put the verdict in the root span's trace metadata (`checker`, `user_corrected`). It is then filterable and visible to judges, but must be known when the root is sent.

## 7. Cost and token accounting

Measured on the cloud. The figures equal the local run exactly.

| Span | Stored |
|---|---|
| claude-sonnet-4-5, in 2150 out 96 | cost 0.00789 (`cost_details` input 0.00645 + output 0.00144) |
| claude-sonnet-4-5, in 4310 out 71 / 4890 out 120 | 0.013995 / 0.01647 |
| Normal task trace total | `total_cost` 0.038355, `total_input_tokens` 11350, `total_output_tokens` 287 |
| Looping task trace total | `total_cost` 0.0369, `total_input_tokens` 11400, `total_output_tokens` 180 |
| Net input 1000 + cache_read 8000, `input_is_net=true` | `input_tokens` 9000, cost 0.0069 (uncached 0.003 + cache 0.0024 + output 0.0015) |
| Gross 9000 + cache_read 8000 | the same 0.0069 |
| gpt-4o, in 1000 out 100 | 0.0035 |
| `acme-local-7b` (unpriced) | tokens kept, `cost:null` |
| `llm.cost.total=0.5` on an LLM span | 0.5: our number wins, and `cost_details` is empty |
| Notte TOOL span, `llm.cost.total=0.00001` | 0.00001, in the trace total |

- **Priced families** (source, price table of 166 entries): OpenAI, Anthropic (including Bedrock and Vertex ids), Gemini, xAI, DeepSeek, Moonshot, Z.AI, Jev.
- **Unpriced:** Mistral, Groq, Llama and Nova get no cost.

## 8. Limits, retention, price

- **Plan of this key.** It is not readable with an API key: the account and billing routes return 403. Measured rate-limit headers are 60 reads/min, 1000 ingest/min and 20 SQL/min, which are the **Free** plan rows. Usage counters are only in the console under Workspace Settings, Billing.
- **Free plan** (docs):
  - 50k events **in total, never reset** (1 trace or 1 span = 1 event)
  - 100 detector runs, and 30 each of chat, RCA and loop runs, all in total
  - 15-day read retention
  - 60 reads/min, 30 exports/min
- **Starter** ($30/mo): 150k events a month, unlimited detectors, 30-day retention, 300 reads/min.
- **Pro** ($200/mo): 90-day retention, 1000 reads/min.
- **What this exploration used:** 4 traces of 8 + 7 + 3 spans, plus 1 resent span. That is about 32 events, roughly 0.06% of Free. A realistic 40-step Browsy task is about 81 events, so Free holds about 600 tasks, ever.

## 9. The Notte integration

Docs, with the span shape measured.

- **No auto-instrumentation.** The recipe is one TOOL span per Notte session, with the cost reported as `hours × $0.01`.
- **Steps inside a session are not traced,** and neither are Notte's LLM tokens.

So we send all of it ourselves:
- one TOOL span per browser action, with target, effect and url_after in metadata
- the model calls
- one session span carrying `llm.cost.total` and the Notte session id

The measured `notte_session` row shows the session span stores its cost and keeps loose attributes as metadata.

## What our data model must hold because of TraceRoot

**Store in our own log**, the source of truth:
- Every `EventBody` exactly.
- Anomalies. Span events are dropped (measured), so they reach TraceRoot only as child spans `anomaly.<type>` with metadata.
- Screenshots and full page text.
- Anything needed after 15 days (Free): skills, site notes, lessons learned.
- Checker verdicts and user corrections. Labels need console-made names first.

**Ids to keep:**
- `traceId`, derived as `sha256(taskId)[0:32]`.
- `step -> spanId`, which labels and findings can point at.
- TraceRoot `finding_id` and `signal_id` per task, from polling findings.
- A small export state (last exported step, root sent yes or no) for resend after a crash. A resent span id replaces the old one (measured).

**On every span:**
- `traceroot.span.metadata` = one JSON object with `task_id`, `step`, and for actions `target`, `effect` and `url_after`.
- Never loose attributes next to it.
- `user.id` and `session.id` too, because of the cross-batch loss.

**On the root span:**
- `user.id`, `session.id`, `traceroot.environment`
- `traceroot.trace.metadata` with `task_id`, `site`, `channel`, `browser`, `model`, `outcome`
- `input.value` = request, `output.value` = answer

**Shape rules:**
- An ask-user wait is a TOOL span `ask_user`.
- A failed action is status 2 plus a message, and an `exception` event whose `exception.type` is our `errorClass`.

**Timing rules:**
- Send the root last. It starts detection once, and its batch rewrites the trace row.
- A crashed task must still get a root (failed or stopped), or it is never judged.

## What a person must do in the web console before detectors work

1. Create at least one detector in project `browsy` (Detectors, New Detector), for example:
   - a loop detector (same tool and target three times with `effect: none`)
   - a task-completion detector
   
   For full coverage set sampling to 100% and a filter such as environment = production. Free allows only 100 judged traces in total.
2. Optional: create the production labels we want to apply by API (`checker_unconfirmed`, `user_corrected`).
3. Optional: a webhook under Settings, Notifications (Admin, public HTTPS), if a "go and look" nudge is wanted.
4. Optional: a GitHub App connection, for RCA with code and fix PRs.

## Not tried

- A detector run, a real finding, signals or RCA: no detector exists, and the key cannot create one.
- Applying a label: no label exists in the project.
- The webhook, the traceroot Agent, GitHub, loops: all console or login only.
- Plan and usage counters: not readable with the API key.
- Gzip bodies, the 413 and 402 limits, large payloads.

## Left in the account

- Four fake traces in project `browsy`, environment `explore`, user `tg-user-fake-1001`:
  - `de9fc3e93409056ed19c5279cd8015ad`: normal task
  - `ecea4d35b6a30b37d473151da90310b1`: looping task
  - the cost-cases trace
  - the in-flight probe (name `browsy.task`, input `in-flight probe`)
- Deleting them needs an admin key or a console action, so they were left. They drop out of reads after 15 days.
- Nothing else was created: no detectors, labels, loops, keys or settings.
