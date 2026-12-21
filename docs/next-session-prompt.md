# Browsy: brief for the next coding session

You are continuing Browsy, a browser agent the owner reaches by Telegram. This file is the whole brief. Read it, then `memory.yaml`, then start.

## What Browsy is

One service. A message from Telegram (later a panel chat and phone) becomes a request. An orchestrator plans it and may start subordinates and workers, at most three levels. Workers drive Notte cloud browsers. Every piece of work is recorded as a span (the owner's own monitoring, CATScan, ported into `src/monitor`). A monitor watches the spans, and when a task wastes steps or fails, a fixer agent studies the run and proposes a fix, which for a website can be a new tested tool the next agent uses.

## Read first

1. `memory.yaml` (project root): current state, blockers, decisions. A hook loads it at session start and blocks the end of a turn that changed project files without updating it. Keep it current: set `now` when you start, move work to `done` with its proof when verified.
2. `src/contracts.ts`: the shared shapes today.
3. The two design boards (ask the owner to paste them if you cannot open them):
   - Classes, with data members and member functions: https://claude.ai/artifact/KYRX2buoQkv7mBohEsegjn
   - Data flow: https://claude.ai/artifact/9CMqo9BGd3hVK5JpXfQaWW
4. `docs/explore/*.md`: what Notte, smol, TraceRoot, Telegram and System One really do, measured with real calls. Trust these over vendor docs.
5. The owner's earlier project, https://github.com/loki52501/Browser_agent (`gh` can read it): source of CATScan and its screens; it also has memory, Vapi, Parallel and a gate. Look there before designing any of those from scratch.

## What exists and works

- Telegram gateway, task queue, single-level agent loop, supervisor checks, model endpoints (Anthropic kind and OpenAI kind, plain HTTP), browser control over CDP with a human-like pointer, change reports, append-only history with caching, the panel server.
- `src/monitor`: CATScan capture, file store, read API at `/monitor/api`, terminal report (`scripts/monitor-report.ts`).
- `explore/imax/`: a script that ran 13 agents on real Notte browsers; `scripted.ts` runs the same shape with a scripted model at no cost.
- `npm test` (198 pass) and `npm run typecheck` (clean). Keep both green.

## Decisions the owner has made (do not reopen)

- Always stop for paying and for typing a password. Otherwise no fixed guardrails: the model judges what needs the owner.
- One orchestrator per request works out how many agents it needs. At most three levels: orchestrator, subordinate, worker. Depth is fewer when the request does not need it. Priorities: latency, then throughput, then cost; the orchestrator is given a cost and time estimate.
- The orchestrator starts fresh each request, with an ephemeral task memory that takes the owner's interruptions mid-task.
- User memory holds a profile (the bot must learn a new user's name), preferences as one JSON object, and notes. Conversations are stored encrypted and kept until the owner deletes them; an idle "dream" job turns them into user memory, recalled by meaning.
- Code as action is 5 lines at most (enforced in `src/agent/tools.ts`), and the orchestrator may use it too. Learned tools for a site or a kind of site may be longer but must implement the Tool interface.
- Use what each provider is trained on: Claude's built-in browser toolset for Claude, OpenAI's computer tool or functions for OpenAI, plain functions for others. One executor underneath, so gates, pointer and spans are the same for all.
- Model the Agent surface on OpenAI's (sessions, send that steers or starts a turn, outcomes, memory and history stores, agents as tools) but provider-neutral: our code supplies state, background runs and events where a provider lacks them.
- Everything runs in Notte browsers. Local Chrome is for tests only.
- Monitoring is CATScan. Our own spans are the source of truth; TraceRoot is a second copy for search across runs.
- The agent must be able to read files the owner uploads.

## The work, in order

Do A and B. Start C only when B's Agent and Tool classes exist, and D after C's ToolTest and ToolLibrary exist (its trial can run earlier).

### A. Port CATScan's screens

Bring `app/web` from the owner's repo (Traces and Trace screens first, then the rest) into a separate `web/` package with its own `package.json`, so the project root keeps no runtime dependencies. The panel serves `web/dist` at `/monitor`. About 35 references to helper, gate and script fields become agents, anomalies and roles; the routes are `GET /monitor/api/traces`, `/traces/:id`, `/spans/:id`. Done means: `node explore/imax/scripted.ts`, then the Trace screen shows the three-level tree with time per layer, tokens, cost and the selected span's input and result, checked in a real browser in light and dark.

### B. Build the classes

As drawn in section 4 of the class board. Replace the `runTask` function with these, keeping behaviour the existing tests cover.

- **Tool**: name, description, inputs, family, levels allowed, scope (everywhere, one site, a kind of site), needs-your-yes, answers-later; `check(args)`, `run(args)`. One registry. The stops for paying and passwords live in the tool, never in a prompt. Browser tools become the superset: target by element reference or coordinate, find, read page, read as text, screenshot, zoom, hover, drag, form value, tabs, upload, several actions per call run in order and stopped at the first failure. Fix the three gaps found on Cleartrip: report a pop-up that covers the page, name icon-only buttons, and make a click report what it actually hit.
- **Model**: `complete`, `present(tools)` returning the provider's own form, `compact`; a `supports` member. Kinds: ClaudeModel, OpenAIModel, ChatModel. Read the provider docs before writing a kind; do not write request shapes from memory.
- **Agent** and **Session**: an agent is name, instructions, model, tools, skills, output shape, team setting, budget. `start(input)` returns a session: id, parent, agent path such as `/root/dune/seats-3pm`, status, turns and items, actions waiting for a yes, usage; `send(message)` steers a working session or starts a turn on an idle one; `cancel`, `approve`, `reject`, `setOutcome`, `events`, `items`. Orchestrator, subordinate and worker are the same class with different tools. A team tool (start an agent, message it, wait, interrupt, list) is how the tree grows; a worker does not get it.
- **Outcome** (the checker): rubric, max tries, verdict pass or needs revision, feedback. It reads the final page fresh and does not see the agent's reasoning.
- **TaskMemory** and **UserMemory**: as on the board.
- **Database**: keep the file stores working; put Postgres behind the same interfaces (`pg` optional, loaded only when a `DATABASE_URL` is set).
- **Channel**: add the name question for a new Telegram user, file receipt, and a panel chat that uses the same gateway.

### C. Watch and fix

Section 5 of the class board.

- **TraceSource** (interface): `getTrace(task)`, `getPayload(span)`, `search(filter)`, `findings(since)`. Kinds: CATScan (ours, immediate) and TraceRoot (outside; plain-HTTP protobuf ingest and polling for findings are already worked out in `explore/traceroot/`).
- **Monitor**: a long-running process, not an agent, because the orchestrator does not outlive its request. `watch(span)` on each step; `judge(task)` against a baseline of usual steps, tokens and time per site and job; `raise(flag)`; `warn(session)` to send a note to the running agent so it can change course now.
- **Flag**: task, site, kind, severity, evidence spans, status.
- **Fixer**: an Agent started per flag, with a budget. It collects the whole run, can look at the page by screenshot and watch the Notte replay, decides whether the cause is a site note, a tool, or a bug in our code (a learned tool must never paper over a gap in the core), and proposes a Fix.
- **ToolSmith**: turns a tool fix into a tool that implements the Tool interface, preferably from the steps of a run that worked; `widen` from one site to a kind of site only after it passes on a second site.
- **ToolTest**: a safety check in code (no paying, passwords, sending, deleting, other sites), then three runs in a fresh Notte browser; pass only if all three pass. Code that is not a page script runs in a smol machine with only named hosts reachable.
- **ToolLibrary**: scope, versions, status (draft, trial, trusted, retired), score from real use, an off switch per tool and one for all. A tool is never edited in place.
- None of this may slow or change a running task: it starts after the answer is sent, uses spare capacity, and its failures stay its own.

### D. Tool jobs: Claude Code in a smol machine

ToolSmith has two ways to draft a tool behind one function: from the steps of a run that worked (no coding agent), or, when nothing worked, by running Claude Code headless in a fresh smol machine. Claude Code never starts itself: a job queue does.

- **Job**: kind (create, fix, widen, retest, investigate), target site or kind of site, tool and version if one exists, evidence (flag, trace, failing step, replay), budget (turns, minutes, spend), status (queued, running, testing, published, rejected, unknown).
- **Raised by**: the fixer's diagnosis, a tool failing in use or its score dropping, a nightly retest, a second site of the same kind, repeated steps across tasks, or the owner (`/fix`, a panel button).
- **Dispatcher**, one job at a time to start: build a workspace bundle (Tool interface, helpers, example tools, evidence, test harness, a brief for this kind of job); create a fresh smol machine from an image with Node and Claude Code installed, smallest workable size, network limited to the model's address and the test browser's address; send the bundle in; start Claude Code headless with a turn and time limit; poll; read back only the tool, its test and the summary; delete the machine; run our own ToolTest outside the machine; publish on trial or reject. Each step is a span.
- **Credentials**: the owner will supply a Claude sign-in token for these sessions. It goes in smol's secret store, bound to the model's address only, so the machine holds a placeholder. Never put it in the bundle, a file, a log or a span. Bindings are fixed at first boot, so every job gets a new machine. The test browser is a fresh Notte session with no profile and no vault; pass its address in as a plain value, because the earlier smol test showed a live browser connection fails through a host that has a secret bound.
- **Limits**: no duplicate jobs for the same site and problem; a cooldown after a fix; three failed fixes retire the tool and tell the owner; a daily budget for the queue; back off when the model says slow down, since these sessions share the owner's plan limits; live tasks always come first; a machine that dies mid-job leaves the job `unknown` and it is retried once.
- **Do this first, as a trial, before building the queue**: one job that asks Claude Code to write a trivial tool for the public test site (https://the-internet.herokuapp.com). It must prove three things: Claude Code starts and signs in inside a smol machine with a placeholder token; the test browser is reachable from inside the machine; and how much memory and time a job takes. Read Claude Code's own documentation for headless use, the sign-in token and permission settings before writing this; do not write its options from memory. Tell the owner the expected cost first.

## Where it will run

The owner plans to run the service on an AWS instance with one smol machine alongside it. Build for that:

- Read every setting from the environment, never from a path on this Windows PC. Nothing may depend on a local Chrome.
- The panel has no sign-in and binds to 127.0.0.1. Keep it that way; it is reached through a tunnel or a private network, never a public port, until it has sign-in.
- Telegram uses long polling, so no inbound port is needed for it.
- Keep `data/` on a disk that survives a restart, and write replay videos and other large files under one configurable folder so they can move to object storage later.
- Start and stop cleanly as a service: on stop, running tasks are stopped, browsers and machines are closed, and the recorder is flushed.
- With one smol machine, tool jobs and code actions share it: one job at a time, and pause the machine when idle rather than leaving it running.

## How to work

- Name the data shape first, then write logic. One structure over scattered conditionals.
- Tests assert behaviour through public functions. Use the local test site and a scripted model for anything that would cost money.
- Prove each piece on the real thing before calling it done, and say plainly what was not verified.
- Before any run that spends money (a real model, Notte, smol): tell the owner the expected cost and cap tokens per run. One earlier task sent 326,000 tokens and exhausted a key.
- Never print a key or a Notte watch link. The watch link is a credential with full control of the browser.
- Do not get past a site's block with proxies or other disguise. AMC blocked Notte; we used another site.
- The owner prefers diagrams and plain words to long text, and wants to approve a design before a new part is built. Parts A, B and C above are approved.
- Not a git repository yet. Do not `git init` or commit unless the owner asks.

## Blocked on the owner

- Anthropic key over its spend limit until 1 January 2027: use the OpenAI endpoint for real runs meanwhile.
- TraceRoot detectors and labels must be created in its web console.
- smol runs one machine at a time on the current key.
