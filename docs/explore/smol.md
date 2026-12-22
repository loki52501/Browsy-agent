# smol cloud: what it provides, for the Browsy data model

Measured 2026-12-21 against `api.smolmachines.com`, with a fresh key, from this Windows PC. The first pass on 2026-12-20 was blocked because the old key had expired (`401 {"code":"expired_key",...}`; a made-up key gets `unknown_key`).

How to read this:

- **Measured** means seen on the wire in this run. **Schema** means from the service-generated `openapi.json` (a copy is in `explore/smol/raw/`, and compact dumps are in `explore/smol/out/schemas.txt`). **Docs** means from smol's Markdown docs. Every section is measured unless it says otherwise.
- Probe scripts are `explore/smol/01-…ts` through `09-…ts` plus `99-cleanup.ts`. Masked request and response logs are in `explore/smol/out/*.jsonl`, and console output is in `out/0N.txt`.
- All runs used 1 vCPU and 256 MB, an explicit network policy, the label `owner=browsy-explore` and `ttlSeconds: 900`.
- Timings are wall clock from this PC and include about 60 to 100 ms of round trip to the API. The fastest authenticated GET took about 80 ms.

## Account this key is on (measured)

- `GET /v1/me` returns `{subject:"key-…", tenantId:"tenant-…", tenantName, tenantStatus:"active", scopes[], registryNamespace:"tenants/<tenantId>", machineVolumes:false, checkpointRestoreVersion:1}`.
- Scopes: `machine:create`, `machine:read`, `machine:exec`, `machine:files`, `machine:delete`, `volume:create`, `volume:read`, `volume:delete` and `usage:read`.
- Plan: **Standard**, `plan-standard`, $0 a month, `allowAlwaysOn:false`.
- Plan ceilings are 20 machines, 8 vCPU and 16 GB. The **effective** ceilings are lower: `effectiveMaxConcurrentMachines: 1`, `effectiveMaxCpus: 2`, `effectiveMaxMemoryMb: 5120`, `effectiveMaxDiskGb: 200`, `effectiveMaxMachines: 20`.
- **Only one machine can run at a time** on this account until the payment hold lifts. `prepaidCreditMicros` is 99,890,433, about $99.89, so credit exists, but the hold still applies (docs: a week after the first payment).

## 1. Machine lifecycle

**Tried:** three rounds of create, start with `?waitReady=true`, get, `exec true` three times, stop and delete with `?includeUsage=true`. Then one `create {start:true, waitReady:true}`, then four images.

**Timings (ms, 3 runs, alpine):**

| step | run 1 | run 2 | run 3 |
|---|---|---|---|
| `POST /v1/machines` (stopped) | 632 | 182 | 176 |
| `POST …/start?waitReady=true` | 1133 | 1203 | 1142 |
| create to ready | 1774 | 1387 | 1321 |
| `exec true` | 106, 114, 108 | 126, 112, 106 | 121, 107, 106 |
| stop | 366 | 379 | 345 |
| delete | 180 | 175 | 188 |

- A single `create {start:true, waitReady:true}` took 1197 ms.
- Inside the guest, `exec` reports `durationMs` of 9 to 14. Nearly all of the ~110 ms is round trip and control plane.
- Readiness by image: `node:22-alpine` took 6846 ms the first time (the image pull), then 1418 to 1804 ms. `python:3.12-alpine` took 5479 ms on first use. `library/alpine:latest` (smolmachine type) took 1519 ms.
- **Restarting a stopped machine is slower than making a new one:** an exec that auto-started a stopped machine took 4954 ms (section 3).

**Runtimes (measured):**

| image | node | python3 | other |
|---|---|---|---|
| `alpine` | no | no | busybox `sh` and `wget` only; no curl, bash or git |
| `node:22-alpine` | Node v22.24.0 | no | |
| `python:3.12-alpine` | no | yes | |

No image ships Node and Python together. Pick the image per tool language.

**Machine record (measured)** returned by create, start and get: `{id:"mach-<32hex>", name, source{type,reference,arch}, arch:"amd64", state, resources{cpus,memoryMb,diskGb:null}, network{mode,…}, env{}, labels{}, workdir, autoStopSeconds, idleAction:"stop", ttlSeconds, ephemeral, ports[], url, createdAt, updatedAt, lastActivityAt, ready, readyAt, branchable, forkable, createdBy:"tenant-…", project:null, capabilities{exec,branch,…}, hint?, diskChainDepth?}`. `hint` appears only while the machine has never started. `diskChainDepth` appears only on GET. Timestamps are RFC 3339 with nanoseconds. States seen: `stopped`, `started` and `paused`.

**Exec response (measured):** `{stdout, stderr, exitCode, durationMs, machineId, stdoutTruncated, stderrTruncated, stdoutB64, stderrB64}`. With `?output=text`, the b64 fields are present but empty strings, not absent.

**Delete with `?includeUsage=true` (measured):** `{machineId, from, to, usage{tenantId, from, to, totalUptimeSeconds, consumedFrom, consumedTo, cpuHours, memoryGbHours, diskGbHours, egressGb, machineCount}, cost{cpuMicros, memoryMicros, diskMicros, volumeMicros, volumeEgressMicros, egressMicros, execMicros, baseMicros, totalMicros, volumeDiscountMicros, freeCreditMicros, creditAppliedMicros, monthlyFeeMicros, amountDueMicros}}`. `volumeEgressMicros` is not in the schema.

**Surprises:**

- `source {type:"image", reference:"alpine"}` comes back as `{type:"smolmachine", reference:"registry.smolmachines.com/library/alpine:latest"}`. The platform rewrites well-known images to its own registry, so a stored `source` will not equal the one we sent.
- `network: blocked` pulled `alpine` fine, because it was cached. The docs warn that an uncached image fails under `blocked`, so the probes use a one-host allow list instead.
- Billing does not match the pricing page: see section 7.

## 2. Running code

**Tried (measured, `node:22-alpine`):**

| case | result |
|---|---|
| JSON on `stdin` (`node -e` reads it) | 200, 141 ms, exit 0, `{"got":{"a":1}}` |
| `echo out; echo err >&2; exit 3` | 200, exit 3, stdout `out\n`, stderr `err\n`. A failing command is still HTTP 200. |
| `env` and `cwd` | both applied |
| `timeoutSeconds: 2` on `sleep 10` | 200 after 2105 ms, **exit 124**, stderr `"\ncommand timed out after 2000ms"` |
| 2 MiB of stdout | 552 ms, `stdout` cut to exactly 1,048,576 chars, `stdoutTruncated:true` |
| `background:true` | returns at once with `stdout:"pid=549\n"` |
| `/code` javascript | 143 ms, works. `/code` python on the Node image gives exit **255**, stderr ``executable file `python3` not found``, still HTTP 200. |

**SSE stream (`POST …/exec/stream`, measured frames):**

```
event: stdout\ndata: line1\ndata: \n\n
event: stderr\ndata: e1\ndata: \n\n
... one pair per second, as the program writes ...
event: exit\ndata: {"exitCode":5}\n\n
```

Output arrives live with no buffering (+127 ms, +1095 ms, +2094 ms, then exit at +3097 ms). A trailing newline shows up as an extra empty `data:` line, so a parser must join `data` lines with `\n`. The schema gives none of this format.

**Resumable exec (`POST …/execs`, measured):**

- The first call returned 201 `{execId, state:"running", done:false, output[{stream,offset,data:<base64>}], next:6, start, end, stdinApplied, tty, interactive, maxStdinFrame:524288, createdAt:<unix ms>}`.
- The same `execId` sent again returned **200** with the same exec still `running`, so retries are idempotent as documented.
- `GET …/execs/{id}?after=6&wait=10` returned `state:"exited", done:true, exitCode:0`.

**Events (`GET …/events`, measured):** an array, newest first: `[{id:"evt-…", level:"info", message:"machine started", createdAt}, …]`.

**Metrics (measured):** `{machineId, at, state, vcpus, memoryLimitMb, cpuMillis, cpuLimitMillicpus:null, memoryMb, rssMb, diskUsedMb, diskGb:20, egressBytes, pressure:null}`. `pressure` was null, though the docs show an object. Default disk is 20 GB; the guest reports 19.7G free.

Docs limits, not tested: the JSON body (and so `stdin`) is capped at 1 MiB. Exec calls cost $0 but count against a per-tenant rate limit.

## 3. Files

**Tried (measured, alpine):**

- `PUT …/files/workspace/tool/in.json?mode=0644` returned **204** in 142 ms and created the parent directory.
- `GET` returned 200 `application/octet-stream` with the exact bytes.
- A missing file returned 404 `{code:"not_found", detail:"file not found: workspace/nope.txt", retryable:false, …}`.
- 5 MiB up took 1098 ms (204). 5 MiB down took 778 ms, byte count exact.
- `PUT /etc/resolv.conf` returned 422 `unprocessable`.

**Stop and start:** stop took 406 ms. The next exec auto-started the machine in **4954 ms**. After that, `/workspace/big.bin` and `/workspace/tool/in.json` were still there and `/tmp` was empty, as documented.

**Surprises:**

- After the stop, the record had no `recovery` field and no `recoveryError`. The docs say every stop takes a recovery point. Either it is not taken for this machine or it is not shown.
- `POST …/snapshot` returned **404** `not_found`, not the documented 501.
- `GET …/checkpoints` returns a **bare array** (`[]`), not an object.

## 4. Network

**Tried (measured, `node:22-alpine`):**

**Default:** a create without `network` recorded `{"mode":"open"}`. The cloud default is open egress. Always send a policy.

**Allow list `example.com`, `api.notte.cc`, `ws.postman-echo.com`:**

| target | result |
|---|---|
| `https://example.com` | 200 |
| `https://api.notte.cc/health` | 200 |
| `wss://ws.postman-echo.com/raw` | echo `ping` |
| `https://www.google.com` | `ENOTFOUND` |
| `https://1.1.1.1` (a raw IP) | `ECONNREFUSED` |

- **The allow list works at DNS.** `nslookup` for a host off the list returns NXDOMAIN. The resolver is `100.96.0.1`.
- **Live swap:** `PUT …/network {allowCidrs, hosts:["www.google.com"]}` took 131 ms and returned 200. From then on google answered 200 and example.com gave ENOTFOUND, with no restart.
- Switching from an allow list to `open` while the machine runs returned 409 `conflict`, as documented.

**Inbound:**

- A guest server on `0.0.0.0:8080` was reached with the API key through `GET …/connect/8080`: 200 `hi from guest`, 90 ms.
- `POST …/port-links` returns `{"urls":{"8080":"https://p8080-<token>.apps.smolmachines.com"}}`. Note the `urls` map keyed by port, which is not in the schema. The link with **no key** returned 200 `hi from guest`. After `DELETE …/port-links` (204), the same link returned 404.
- With a published port, the record's `url` became `https://api.smolmachines.com/proxy/<machineId>` once ready.

**Surprise:** a create with `ports:[8080]`, `waitReady:true` and nothing listening took **13.5 s** to answer, and the record then showed `ready:false`. waitReady waits for the port and then gives up, apparently after about 13 s. Do not use `waitReady` on a machine whose server starts only after an exec.

### The Browsy case: wss plus Notte HTTPS, allow list = only `api.notte.cc` and `ws.postman-echo.com` (measured, `09-wss-cred.ts`)

| | A: no credential bound | B: dummy credential bound to both hosts |
|---|---|---|
| `wss://ws.postman-echo.com/raw` echo | **works** (`ping`, 280 ms) | **fails** (`Received network error or non-101 status code`) |
| `https://api.notte.cc/health` | 200 `{"status":"healthy",…}` | 200 |
| `https://api.notte.cc/` | 200 (same body) | 200 |
| `https://example.com` (off the list) | ENOTFOUND | ENOTFOUND |

This confirms the docs: **binding a credential to a host kills WebSockets to that host**, while HTTPS to it keeps working.

The design rule follows. A sandboxed tool may hold the Notte key as a placeholder for `api.notte.cc` REST calls. The Notte CDP `wss://` host must be a different host with no credential bound, and the CDP URL must work without a key. If it needs the key in its URL, the key has to travel in the URL, and smol refuses placeholders in URLs. The Notte key was never sent into a machine.

## 5. Pause and resume

**Tried (measured, alpine, 256 MB):** a background loop wrote a counter to `/workspace/counter` every second, and a marker went into `/tmp`.

| step | result |
|---|---|
| counter before pause | 5 |
| `POST …/pause` | 200 in **1295 ms**, `state:"paused"` at once |
| `GET …/pause` | `{machineId, state:"paused", wakeOnRequest:false, checkpoint{id:"ckpt-…", status:"creating", sizeBytes:0, arch, createdAt, downloadUrl:"/v1/checkpoints/<id>/download", engineVersion:"1.43.0"}}` |
| exec while paused | 409 `conflict` |
| `POST …/resume` | 200 in **647 ms**, `state:"started"` |
| after resume | `/tmp` marker present; counter read 5, then 7 two seconds later |

- The process survived and continued from where it froze. The exec right after resume took 2287 ms, of which 2000 ms was the command's own `sleep 2`.
- The checkpoint moved to `available` with `sizeBytes: 44,456,627` (44 MB for a 256 MB guest). It **outlived the resume**, so the script deleted it (204).
- That machine's settled cost was 926 micro-dollars for about 20 s alive.
- Storage price of a paused checkpoint is not published and was not measured.
- Resume (0.65 s) is much faster than restarting a stopped machine (about 5 s).

**Does a paused machine hold the one running slot? (measured 2026-12-22, `explore/smol/10-paused-slot.ts`)** No. With A paused, B (1 vCPU, 256 MB) was created and started: 201 `started`. Then `POST /resume` on A returned 422 `unprocessable` while B ran, so resuming needs the slot. An exec on paused A returned 409 `conflict` and did not wake it. `create` accepts `idleAction:"pause"` with `autoStopSeconds:120` and echoes both. `/v1/capacity` counted 2 machines and 0 started. A checkpoint still being captured refuses deletion with 409 `checkpoint capture is still in progress`; it deleted (204) a few seconds later. Without `resources`, create asks for 4 vCPU and 8 GB and is refused with 422 on this account.

## 6. Secrets

**Plain env (measured):** `env:{PLAIN_ENV:…}` at create reads back as `{"PLAIN_ENV":"[REDACTED]"}`. Inside the guest it is plaintext. `PUT …/env` took 131 ms (200, redacted reply), and the next exec saw the new value at once.

**Stored credential (measured):**

- `PUT /v1/credentials/{name} {envVar, hosts, value}` returned 200 `{name, envVar, hosts, createdAt, updatedAt, runningMachines{live:[], nextStart:[]}}`.
- `GET /v1/credentials` is a **bare array** of `{name, envVar, hosts, createdAt, updatedAt}`, with no value.
- The machine record has **no `credentials` field**, so the record cannot tell you what a machine binds. Our side must remember it.
- The guest's variable holds `SMOL_PLACEHOLDER_<NAME_UPPERCASED>_<32 hex>`. The placeholder includes our credential name, so do not put anything sensitive in credential names.
- Binding a credential also sets `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS` to `/run/smolvm/ca-bundle.pem`. That is how the interception works.

**Proof the real value arrives (measured, `06b-cred-proof.ts`, dummy values only):**

- The guest sent `Authorization: Basic $DUMMY_BASIC` (a placeholder) to `httpbin.org/basic-auth/browsy/dummypass` and got 200 `authenticated:true`. A wrong literal value got 401.
- A `setHeader:"authorization"` credential on `postman-echo.com`, with the guest sending no header at all, got 200 `authenticated:true`.
- Both styles work.

**Trap:** an echo service such as `httpbin.org/headers` shows the *placeholder*, because smol scrubs the value out of responses from credential hosts. An echo test therefore looks like substitution failed when it worked.

Not measured: rotating a value under a live machine, and rebinding a started machine (docs: 409).

## 7. Limits and cost (measured)

- The account limits are listed at the top of this file. The binding constraint is **1 running machine**.
- `GET /v1/capacity` returns `{machines:1, startedMachines:0, startedMemoryMb:0, branchSources:[]}` both before and after this run, while `GET /v1/machines` returned `[]`. The machine count in capacity is stale or counts something the list hides. Our quota logic should not trust it.

**What a short machine really costs.** The pricing page says the base fee is $0.04 an hour with a 1-minute minimum, and CPU is billed by vCPU-hours consumed. Reality: every machine, even one alive for 2 s, was billed `cpuHours: 0.01667` (exactly 1 vCPU-minute, 833 micros) and `baseMicros` of 0 to 67. Totals per machine were 854 to 926 micros. **The 1-minute minimum lands on CPU, and the base fee is nearly zero.** `totalUptimeSeconds` stayed 0 on each delete and 6 for the whole account, so uptime metering does not track short machines.

**Spend for this exploration:**

- The period total went from 109,734 to 143,286 micros, so **about $0.034** for 23 machines. That is more than 23 × 900 micros, so first image pulls and the longer-lived machines cost more.
- `prepaidCreditMicros` had not moved by the end of the run (99,890,433). The balance settles later.

## 8. Tool sandbox, end to end (measured, `08-tool-sandbox.ts`)

The tool reads `{url}` on stdin, fetches the URL, and prints `{ok,status,title}`. It runs on `node:22-alpine` with only `example.com` allowed. Each run is: upload `tool.mjs` (`PUT …/files`), `exec node /workspace/tool.mjs` with stdin JSON, parse stdout.

**Cold, one ephemeral machine per run (create-and-ready, upload, exec, delete):**

| run | total | create to ready | upload | exec | delete | cost (micros) |
|---|---|---|---|---|---|---|
| 1 | 2317 ms | 1702 | 110 | 279 | 218 | 863 |
| 2 | 2132 ms | 1511 | 118 | 279 | 219 | 865 |
| 3 | 2082 ms | 1486 | 101 | 277 | 214 | 861 |

**Warm, one machine reused, 5 runs (upload plus exec):** 389, 461, 479, 462 and 464 ms. The whole warm machine (about 5 s alive) cost 905 micros. Every result was correct (`title: "Example Domain"`).

A tool fetching a host off the list got `{ok:false, error:"ENOTFOUND"}` and exit 1. The sandbox failure is clean and easy to classify.

**Cheapest correct shape.**

- Cost per machine is roughly a flat **~$0.00086** whatever its life under a minute. A warm machine costs that once and adds only about 0.4 s per run. A cold machine costs it every run and adds about 1.7 s.
- Proposed rule: per agent task, **one warm sandbox machine per tool language and network policy**, created with `autoStopSeconds` of about 60 and reused for every tool call in that task. Delete it when the task ends.
- Test a newly written or changed tool on a **fresh ephemeral machine** (about 2.1 s, about $0.0009), so a broken tool cannot poison the warm one.
- If idle gaps are long, prefer `idleAction:"pause"`: resume takes 0.65 s, while restarting a stopped machine takes about 5 s.
- **On this account only one machine can run at once.** A warm sandbox blocks every other machine, including a future "agent's own box". Until the hold lifts, the scheduler must keep one machine and serialize its use.

## 9. smolvm locally on this PC (repo docs, not installed)

- Native Windows x86_64 is a supported host: unzip `smolvm-1.43.0-windows-x86_64.zip` (47.8 MB, released 2026-12-20) and run `smolvm.exe`. It needs the **Windows Hypervisor Platform**.
- This PC runs Windows 11 Home with 12 logical CPUs and 16.5 GB of RAM. `HypervisorPresent` is True and Developer Mode is on, which the first run needs for symlinks. Whether the WHP feature is enabled needs an elevated shell to check.
- Windows limits: each running machine reserves its full memory, a live branch needs `--freeze-source`, `checkpoint --store` and Vulkan are unavailable, and host mounts appear root-owned with mode 0755.
- Cloud machines run kernel 6.18.67 on x86_64.

## What our data model must hold because of smol

- **SandboxMachine:**
  - `machineId` (`mach-<32hex>`, primary key).
  - `name` (unique per account; lets us recover from a create timeout with `GET ?name=`).
  - `labels` (our `taskId`, `toolId` and `runId`; `?label=` is the only server-side filter; max 32 pairs).
  - The `source` **as returned** (it gets rewritten).
  - `resources`.
  - `networkPolicy` (mode and hosts; it can change live).
  - `boundCredentials[]`. smol does not return this, so we must store it.
  - `ports`, `autoStopSeconds`, `idleAction`, `ttlSeconds`, `ephemeral`.
  - `state` and `ready`/`readyAt`, as separate fields; `state` is an open string.
  - `createdAt`, `lastActivityAt`, and the settled cost.
- **ExecResult:** `exitCode`, `stdout`, `stderr`, `stdoutTruncated`, `durationMs` (guest side), our wall time, and `x-request-id`. Classify outcomes as ok, failed, timed out (exit 124), interpreter missing (exit 255), blocked by network (ENOTFOUND in the tool's output), and **maybe ran** (503 `machine_interrupted`). Every one of these comes back as HTTP 200 except the last.
- **ResumableExec:** the `execId` we choose (idempotency key), the cursor `next`, `done` and `exitCode`. Output is base64 chunks with offsets.
- **Checkpoint:** `checkpointId` (`ckpt-…`), `machineId`, `status` (`creating`, then `available`), `sizeBytes`, `createdAt`. It outlives pause, resume and the machine itself, so **cleanup must delete checkpoints explicitly**.
- **Credential:** `name` (it appears inside the guest's placeholder, so it is not secret but should not be sensitive), `envVar` or `setHeader`, `hosts[]`. The value is write-only on smol and must be write-only in our store too. The Notte and model keys belong here, never in `env`. A credential host loses WebSocket, so model each host's use: REST with a key, or wss with no key.
- **Secrets on our side:** the smol API key (`smk_…`, with scopes and an **expiry**; the last one expired and blocked a whole run, so store `expiresAt` and alert early), port-link URLs (login-free and bearer-equivalent until revoked), connect tokens and ws-tickets, and `env` values.
- **Money:** integer micro-dollars. Take the settled cost from `DELETE ?includeUsage=true` and store it on the run.
- **Quota:** `effectiveMaxConcurrentMachines` (1 here) is a first-class scheduler input. Read it from `GET /v1/account`, not from `/v1/capacity`.
- **Errors:** problem+json `code`, `retryable`, `Retry-After`, `x-request-id`.

## Not tried

- Branches, cache disks, volumes, groups, managed agents (`/v1/agents`), the interactive terminal WebSocket, checkpoint restore and rollback, export.
- Credential value rotation on a live machine. Truncation of `stdoutB64` without `?output=text`. A 1 MiB-plus stdin.
- Timeouts longer than 2 s. Rate limits (429).
- Local smolvm on this PC.

## State left in the account

- After `99-cleanup.ts`, measured: `GET /v1/machines` returns `[]`, `GET /v1/checkpoints` returns `[]`, and `GET /v1/credentials` returns `[]`.
- No API key was created.
- No key text appears in any file under `explore/smol/`.
