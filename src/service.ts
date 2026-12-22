import { dirname, join } from 'node:path';
import { BrowsyAgent } from './agent/agent.ts';
import { createCrew } from './agent/crew.ts';
import { createOutcome, DEFAULT_RUBRIC } from './agent/outcome.ts';
import { chatRecord, pastTasksTool, personRecord } from './memory/chatRecord.ts';
import { progressTool } from './tools/progress.ts';
import { localChrome } from './browser/local.ts';
import { notteBrowser } from './browser/notte.ts';
import { notteVaults } from './browser/notteVault.ts';
import { loginDesk } from './channels/loginReply.ts';
import { askName } from './channels/nameQuestion.ts';
import { createTelegramChannel } from './channels/telegram.ts';
import { parseModelChoice, readConfig } from './config.ts';
import { TERMINAL } from './contracts.ts';
import type { EventStore, Inbound, Model, ModelChoice, Task, TaskId } from './contracts.ts';
import { createGateway } from './gateway.ts';
import { openPgUserMemory, openUserMemory, USER_TABLES, type UserStore } from './memory/userMemory.ts';
import { parseHistoryKey, unseal } from './memory/historyKey.ts';
import { DREAM_TABLES, dreamView, fileDreamLog, pgDreamLog, startDreaming, undoChange, undoPass } from './memory/dream.ts';
import { EMBEDDING_TABLES, meaningOf, openAiEmbedder, startEmbedding } from './memory/embeddings.ts';
import { openPgEventLog, openPgLog, type Flushing } from './pgLog.ts';
import { openPostgres } from './postgres.ts';
import { ChatModel } from './models/chatModel.ts';
import { ClaudeModel } from './models/claudeModel.ts';
import { OPENAI_PRICE_TABLE, priceOf } from './models/prices.ts';
import type { Price } from './models/items.ts';
import { endpointOf, modelJudge } from './models/router.ts';
import { createMonitor } from './monitor/index.ts';
import { priceFor, pricesFromConfig } from './monitor/pricing.ts';
import { openPriceBook } from './settings/prices.ts';
import { openLimitBook } from './settings/limits.ts';
import { openRoster, parseChatId, usersFileOf } from './settings/users.ts';
import { limitBrowsers } from './browser/limit.ts';
import { startPanel } from './panel/server.ts';
import { createRunner } from './runner.ts';
import { openStore } from './store.ts';
import { coreTools } from './tools/index.ts';
import { openBaselines } from './watch/baseline.ts';
import { createFixer, FIXER_INSTRUCTIONS, FIXER_OUTPUT } from './watch/fixer.ts';
import { createRedactor } from './redact.ts';
import { replayDirOf } from './monitor/replays.ts';
import { bookRouter, openEndpointBook } from './settings/endpoints.ts';
import type { PanelSettings } from './panel/server.ts';
import { createComputers } from './computer/computers.ts';
import { sharedLease } from './computer/fileLease.ts';
import { markInFlight } from './live.ts';
import { smolClient } from './jobs/smol.ts';
import { openRecipeLibrary } from './recipes/library.ts';
import { siteNotesFrom } from './recipes/notes.ts';
import { useRecipeTool } from './recipes/tool.ts';
import { createRegistry } from './tools/registry.ts';
import { createWatchMonitor } from './watch/monitor.ts';
import { createRepair } from './watch/repair.ts';
import { createToolSmith } from './watch/toolSmith.ts';
import { fixerView, removeNote, removeRecipe, type FixerViewDeps } from './watch/view.ts';
import { catscanTraces } from './watch/traces.ts';

export type Service = {
  panelUrl: string;
  store: EventStore;
  /** Resolves when no task is running. */
  idle(): Promise<void>;
  stop(): Promise<void>;
};

/** Wires every part from environment values. The only place that knows all of them. */
export async function startService(env: Record<string, string | undefined>, log: (line: string) => void = console.log): Promise<Service> {
  // The model endpoints and keys: BROWSY_MODELS_FILE (mode 600) once Settings has changed one, else the env keys.
  const book = openEndpointBook({ env, ...(env.BROWSY_MODELS_FILE ? { file: env.BROWSY_MODELS_FILE } : {}) });
  const models = bookRouter(book);
  const config = readConfig(env, models.endpoints());

  // Model prices: the built-in tables and MONITOR_PRICES, under the owner's prices from Settings
  // (BROWSY_PRICES_FILE, by default prices.json beside the models file or in the data folder).
  const prices = openPriceBook({
    file: env.BROWSY_PRICES_FILE || (env.BROWSY_MODELS_FILE ? join(dirname(env.BROWSY_MODELS_FILE), 'prices.json') : join(config.dataDir, 'prices.json')),
    base: { ...OPENAI_PRICE_TABLE, ...pricesFromConfig(env.MONITOR_PRICES) },
  });

  // How much runs at once: BROWSY_LIMITS_FILE, by default limits.json beside the prices; the env values are the defaults.
  const limits = openLimitBook({
    file: env.BROWSY_LIMITS_FILE || (env.BROWSY_MODELS_FILE ? join(dirname(env.BROWSY_MODELS_FILE), 'limits.json') : join(config.dataDir, 'limits.json')),
    env,
  });

  // Each person's logins: a Notte vault per chat, whose ids are kept in vaults.json beside the prices.
  const notteBase = env.BROWSY_NOTTE_BASE_URL?.trim() || undefined;
  const vaults =
    config.browser.kind === 'notte'
      ? notteVaults({
          apiKey: config.browser.apiKey,
          ...(notteBase ? { baseUrl: notteBase } : {}),
          file: env.BROWSY_VAULTS_FILE || (env.BROWSY_MODELS_FILE ? join(dirname(env.BROWSY_MODELS_FILE), 'vaults.json') : join(config.dataDir, 'vaults.json')),
        })
      : undefined;

  // Browsy's own stores go to Postgres when DATABASE_URL is set; files under the data folder otherwise.
  const databaseUrl = env.DATABASE_URL?.trim();
  const db = databaseUrl ? await openPostgres(databaseUrl) : undefined;
  const flushing: Flushing[] = [];
  const onDb = async <L extends Flushing>(opened: Promise<L>): Promise<L> => {
    const store = await opened;
    flushing.push(store);
    return store;
  };
  const onError = (error: unknown): void => log(`A write to Postgres failed: ${error instanceof Error ? error.message : String(error)}`);
  const eventLog = openStore({ ...(db ? { log: await onDb(openPgEventLog(db, { onError })) } : { file: join(config.dataDir, 'events.jsonl') }), defaults: config.defaults });
  // CATScan: one trace per request, made of spans. MONITOR=off leaves every part as it is.
  const monitor = await createMonitor({
    env,
    dataDir: config.dataDir,
    settings: () => ({ ...eventLog.state().models }),
    prices: () => prices.table(),
    taskOf: (traceId) => {
      const task = eventLog.state().tasks.get(traceId as TaskId);
      return task ? { id: task.id, request: task.request, channel: task.channel.kind, status: task.status, createdAt: task.createdAt } : null;
    },
  });
  const store = monitor.events(eventLog);
  const router = monitor.router(models);
  // Every browser of every task (and of the repair runs) counts toward the browsers-at-once limit, read at each open.
  const browser = limitBrowsers(
    config.browser.kind === 'notte'
      ? monitor.browser(notteBrowser({ apiKey: config.browser.apiKey, ...(notteBase ? { baseUrl: notteBase } : {}), vaultFor: vaults!.vaultFor, proxies: () => limits.current().notteProxies, onSession: (sessionId) => monitor.telemetry.annotate({ sessionId }), replayDir: replayDirOf(env, config.dataDir), paymentMode: env.BROWSY_PAYMENT_MODE === 'live' ? 'live' : 'test' }), { get proxies() { return limits.current().notteProxies; } })
      : monitor.browser(localChrome({ headless: config.browser.headless }), { headless: config.browser.headless }),
    () => limits.current().browsersAtOnce,
  );
  // A model's usage reads its price at each call, so a price changed in Settings applies from the next call.
  const unpriced = new Set<string>();
  const price = (model: string) => (): Price => {
    const listed = priceOf(priceFor(model, prices.table()));
    if (!listed && !unpriced.has(model)) {
      unpriced.add(model);
      log(`No price is known for model "${model}": its calls count tokens but no cost. Set its price on the Settings screen.`);
    }
    return listed ?? { input: 0, output: 0 };
  };
  // Every model call is a model span with tokens and cost: a ChatModel calls through the monitored
  // router, and a ClaudeModel, which makes its own requests, is wrapped itself.
  const modelFor = (choice: ModelChoice): Model => {
    const kind = models.endpoints().find((endpoint) => endpoint.name === choice.endpoint)?.kind;
    if (kind === 'anthropic') {
      const endpoint = book.configOf(choice.endpoint);
      const claude = new ClaudeModel({ apiKey: endpoint?.key ?? '', baseUrl: endpoint?.baseUrl || undefined, model: choice.model, price: price(choice.model) });
      return monitor.model(claude, choice.endpoint);
    }
    return new ChatModel({ endpoint: endpointOf(router, choice.endpoint), model: choice.model, price: price(choice.model) });
  };

  // Who is served: the env file's chats, the owner, and the people the owner added with /user add.
  const ownerId = parseChatId(env.BROWSY_OWNER_CHAT_ID);
  const roster = openRoster({ file: usersFileOf(env, config.dataDir), envIds: config.allowedChatIds, ...(ownerId === undefined ? {} : { ownerId }) });
  // Files the person sends are saved here, and only files in here can be read or uploaded by a tool.
  const filesDir = join(config.dataDir, 'files');
  // The recipe library: a worker on a site gets its notes, and use_recipe listing its recipes. A recipe
  // is data that our replayer carries out; nothing in it runs as code here.
  const library = openRecipeLibrary({ file: db ? await onDb(openPgLog(db, 'recipes', { onError })) : join(config.dataDir, 'watch', 'recipes.jsonl'), onBadLine: (line) => log(`Recipe not loaded: ${line}`) });
  // The agents' computers: a smol machine per person, paused between requests. Without smol, workers have none.
  const computers = config.computer
    ? createComputers({ smol: smolClient({ apiKey: config.computer.smolApiKey, ...(config.computer.smolBaseUrl ? { baseUrl: config.computer.smolBaseUrl } : {}) }), lease: sharedLease(env), image: { type: 'smolmachine', reference: config.computer.image }, telemetry: monitor.telemetry })
    : undefined;
  await computers?.tidy().catch((error: unknown) => log(`Could not tidy the agents' computers: ${error instanceof Error ? error.message : String(error)}`));
  // web_search: Parallel Search when PARALLEL_API_KEY is set. The orchestrator on Claude uses Anthropic's own search.
  const parallelKey = env.PARALLEL_API_KEY?.trim();
  const tools = createRegistry(coreTools({ filesDir, computer: computers !== undefined, telemetry: monitor.telemetry, payer: (chatId) => chatId !== undefined && chatId === roster.owner, ...(vaults ? { vaults } : {}), ...(parallelKey ? { search: { apiKey: parallelKey } } : {}) }), {
    recipeTool: (sites) => useRecipeTool(sites.flatMap((site) => library.recipesFor(site)), { record: (id, passed) => library.record(id, passed), telemetry: monitor.telemetry }),
  });
  const siteNotes = siteNotesFrom(() => library.notes());
  if (db) await db.query(USER_TABLES);
  // Conversation history is sealed with BROWSY_HISTORY_KEY, which only the env file holds.
  const historyKey = env.BROWSY_HISTORY_KEY?.trim() ? parseHistoryKey(env.BROWSY_HISTORY_KEY) : undefined;
  const sealing = historyKey ? { key: historyKey } : {};
  // Recall by meaning: with Postgres and an OpenAI key, notes and history are embedded in the background.
  const embedder = db && env.OPENAI_API_KEY ? openAiEmbedder({ apiKey: env.OPENAI_API_KEY, ...(env.OPENAI_BASE_URL ? { baseUrl: env.OPENAI_BASE_URL } : {}) }) : undefined;
  if (db && embedder) await db.query(EMBEDDING_TABLES);
  const embedding = db && embedder ? startEmbedding({ db, embedder, plain: (stored, chatId) => unseal(historyKey, chatId, stored), log }) : undefined;
  const users = new Map<number, UserStore>();
  const userOf = (chatId: number): UserStore => {
    let user = users.get(chatId);
    if (!user) users.set(chatId, (user = db ? openPgUserMemory({ db, chatId, ...sealing, ...(embedder ? { meaning: meaningOf(db, embedder, chatId) } : {}) }) : openUserMemory({ dataDir: config.dataDir, chatId, ...sealing })));
    return user;
  };
  const runner = createRunner({
    store,
    browser,
    maxConcurrent: limits.started.tasksAtOnce,
    // One orchestrator per request, on the model the task was created with; the judge model checks its answer.
    agent: async (task) => {
      const user = userOf(task.channel.chatId);
      const [profile, preferences] = await Promise.all([user.getProfile(), user.preferences()]).catch(() => [undefined, {}] as const);
      return createCrew({
        tools,
        siteNotes,
        model: modelFor(task.model),
        ...(config.workerModel ? { workerModel: modelFor(config.workerModel) } : {}),
        outcome: createOutcome({ rubric: DEFAULT_RUBRIC, model: modelFor(store.state().models.judge) }),
        telemetry: monitor.telemetry,
        // What this chat said and did before, so a "resume" or a follow-up starts from what was found.
        chat: [personRecord(profile, preferences), chatRecord(store, task)].filter(Boolean).join('\n'),
        orchestratorTools: [
          pastTasksTool({ store, chatId: task.channel.chatId, searchHistory: (query) => user.searchHistory(query) }),
          progressTool({ send: (text) => void store.append({ type: 'task.update', taskId: task.id, text }) }),
        ],
      });
    },
    telemetry: monitor.telemetry,
    ...(computers ? { computer: (task: Task) => computers.forRequest({ kind: 'user', user: `tg-${task.channel.chatId}` }) } : {}),
    // Links only the person may have (a live browser link, a payment approval) go to their own chat on the
    // untraced channel, past the scrubber: never into the event log, spans or the journal.
    tellPrivately: async (task: Task, text: string) => {
      await untracedTelegram.send(task.channel, text);
    },
    // What was said and done goes into the person's history, which searchHistory reads.
    onItem: (task, session, item) => void userOf(task.channel.chatId).remember(session, item).catch((err: unknown) => console.error(`Could not remember an item of task ${task.id}:`, err)),
  });

  const untracedTelegram = createTelegramChannel({
    token: config.telegramToken,
    baseUrl: config.telegramBaseUrl,
    ...(roster.owner === undefined ? {} : { allowed: roster.allowed }),
    filesDir,
  });
  const telegram = monitor.channel(untracedTelegram);
  // What goes to the person is scrubbed as the log is: an error that echoes a key or a Notte link does not reach the chat.
  const scrub = createRedactor(env);
  const channel: typeof telegram = { ...telegram, run: (on, signal) => telegram.run(on, signal), openThread: (chat, title) => telegram.openThread(chat, title), send: (to, text, opts) => telegram.send(to, scrub(text), opts) };
  const judge = modelJudge((req) => router.complete(store.state().models.judge, req));
  // Settings: a key or base address change waits for the owner's yes in Telegram.
  const owner = roster.owner;
  let askedAt: number | undefined;
  const confirm = (inbound: Inbound): string | undefined => {
    if (!book.pending() || owner === undefined || inbound.channel.chatId !== owner) return undefined;
    const said = inbound.text.trim().toLowerCase();
    const answering = inbound.replyToMessageId !== undefined && inbound.replyToMessageId === askedAt;
    const waitingTask = [...store.state().tasks.values()].some((t) => t.status === 'waiting_user');
    if (!answering && waitingTask) return undefined;
    if (/^(yes|y|yep|apply)\b/.test(said)) {
      const applied = book.confirm();
      return applied ? `Applied: ${applied.name} (${applied.kind}). The next model call uses it.` : 'Nothing to apply: the change waited more than 10 minutes and was dropped.';
    }
    if (/^(no|n|cancel)\b/.test(said) || answering) {
      book.drop();
      return 'Not applied. The endpoint stays as it was.';
    }
    return undefined;
  };
  const limitsView = () => ({ saved: limits.current(), running: { tasksAtOnce: limits.started.tasksAtOnce, browsersAtOnce: limits.current().browsersAtOnce, notteProxies: limits.current().notteProxies } });
  const settings: PanelSettings = {
    view: () => ({ endpoints: book.list(), roles: store.state().models, pending: book.pending(), owner: owner !== undefined, prices: prices.rows(), limits: limitsView() }),
    setLimits(next) {
      limits.set(next);
      return limitsView();
    },
    setPrice(model, price) {
      prices.set(model, price);
      return prices.rows();
    },
    async propose(input) {
      if (owner === undefined) return { ok: false, error: 'No Telegram chat is allowed (TELEGRAM_ALLOWED_CHAT_IDS), so a change cannot be confirmed.' };
      const asked = book.propose(input);
      if (!asked.ok) return asked;
      try {
        askedAt = (await channel.send({ kind: 'telegram', chatId: owner }, asked.ask)).messageId;
      } catch (error) {
        book.drop();
        return { ok: false, error: `Telegram could not be reached to ask you: ${error instanceof Error ? error.message : String(error)}` };
      }
      return { ok: true, pending: asked.pending };
    },
  };
  // BROWSY_DREAM=on: after BROWSY_DREAM_IDLE_MIN idle minutes, each person's new history is read for what lasts
  // about them, on BROWSY_DREAM_MODEL (default the judge). Any message or task stops it at once.
  const dreamOn = env.BROWSY_DREAM === 'on';
  if (db && dreamOn) await db.query(DREAM_TABLES);
  const dreamLog = dreamOn ? (db ? pgDreamLog(db) : fileDreamLog(config.dataDir)) : undefined;
  const dreamSpec = env.BROWSY_DREAM_MODEL?.trim();
  const dreamModel = dreamSpec ? parseModelChoice(dreamSpec, models.endpoints(), models.endpoints()[0]?.name ?? '') : undefined;
  if (dreamSpec && !dreamModel) log(`BROWSY_DREAM_MODEL "${dreamSpec}" names no endpoint; the dream job uses the judge model.`);
  const inFlight = (): number => [...store.state().tasks.values()].filter((task) => !TERMINAL.includes(task.status)).length;
  const idleMin = Number(env.BROWSY_DREAM_IDLE_MIN?.trim() || 20);
  const idleMinutes = Number.isFinite(idleMin) && idleMin > 0 ? idleMin : 20;
  const dream = dreamLog
    ? startDreaming({
        people: () => roster.list().map((user) => user.chatId),
        userOf,
        complete: (req) => router.complete(dreamModel ?? store.state().models.judge, req),
        log: dreamLog,
        telemetry: monitor.telemetry,
        inFlight,
        idleMs: idleMinutes * 60_000,
        say: log,
      })
    : undefined;
  const stopWaking = dream ? store.subscribe((event) => ('taskId' in event ? dream.wake() : undefined)) : () => undefined;
  const gateway = createGateway({ store, channel, control: runner, judge, router, confirm, roster, ...(dreamLog ? { undoDream: (trace: string) => undoPass(trace, userOf, dreamLog) } : {}), personName: async (chatId) => { const p = await userOf(chatId).getProfile(); return p.callMe ?? p.name; } });
  // After the gateway listens, so the person hears about each task the restart stopped.
  runner.recover();
  // BROWSY_LIVE=1 (the live service only): a marker while any request is in flight, so tool jobs,
  // recipe tests and exploration runs on this machine keep off Notte and smol until it is idle.
  const live = env.BROWSY_LIVE === '1';
  const unmark = live ? store.subscribe(() => markInFlight(inFlight(), env)) : () => undefined;
  if (live) markInFlight(inFlight(), env);

  // BROWSY_WATCH=on: the watch monitor reads each span as it lands and judges a task once its answer
  // has gone out; then the fixer takes each open flag of that task. Both work from their own queues,
  // so nothing here waits on them, and what fails in them stays in them.
  const stopWatching: (() => void)[] = [];
  const watching = env.BROWSY_WATCH === 'on' && monitor.store !== null;
  let watched: Pick<FixerViewDeps, 'flags' | 'fixes' | 'getTrace'> = {};
  if (watching && monitor.store) {
    const traces = catscanTraces(monitor.store);
    const watch = createWatchMonitor({
      traces,
      baselines: openBaselines(db ? await onDb(openPgLog(db, 'baselines', { onError })) : join(config.dataDir, 'watch', 'baselines.jsonl')),
      sessions: (id) => runner.session(id),
      file: db ? await onDb(openPgLog(db, 'flags', { onError })) : join(config.dataDir, 'watch', 'flags.jsonl'),
    });
    const fixerAgent = new BrowsyAgent(
      { name: 'fixer', level: 'orchestrator', instructions: FIXER_INSTRUCTIONS, model: modelFor(store.state().models.judge), tools: [], output: FIXER_OUTPUT, team: { on: false } },
      { telemetry: monitor.telemetry },
    );
    const repair = createRepair({
      monitor: watch,
      fixer: createFixer({ agent: fixerAgent, traces }),
      smith: createToolSmith({ traces }),
      library,
      browser,
      telemetry: monitor.telemetry,
      file: db ? await onDb(openPgLog(db, 'fixes', { onError })) : join(config.dataDir, 'watch', 'fixes.jsonl'),
      log,
    });
    watched = { flags: () => watch.flags(), fixes: () => repair.fixes(), getTrace: (trace) => traces.getTrace(trace as TaskId) };
    const judged = new Set<TaskId>();
    stopWatching.push(
      monitor.onSpan((span) => watch.watch(span)),
      watch.onFlag((flag) => log(`Flag: ${flag.kind} (${flag.severity}) on task ${flag.task}${flag.site ? ` at ${flag.site}` : ''}.`)),
      store.subscribe((event) => {
        if (event.type !== 'channel.sent' || judged.has(event.taskId)) return;
        const task = store.state().tasks.get(event.taskId);
        if (!task || !TERMINAL.includes(task.status)) return;
        judged.add(task.id);
        void monitor
          .flush()
          .then(() => watch.judge(task.id))
          .then(() => repair.repair(task.id))
          .catch(() => undefined);
      }),
    );
  }

  // CATScan's Fixer and Dream screens. Taking a note or recipe out is kept in the library and said in the log.
  const said = async (done: Promise<{ ok: boolean; message: string }>) => {
    const result = await done;
    if (result.ok) log(`Fixer screen: ${result.message}`);
    return result;
  };
  const dreamOff = async () => ({ ok: false, message: 'The dream job is off (BROWSY_DREAM=on turns it on).' });
  const panel = await startPanel({
    store,
    control: runner,
    router,
    port: config.panelPort,
    trustedHosts: config.panelHosts,
    monitor: monitor.api,
    settings,
    watch: {
      view: () => fixerView({ on: watching, library, ...watched }),
      removeNote: (key) => said(removeNote(library, key)),
      removeRecipe: (name) => said(removeRecipe(library, name)),
    },
    dream: {
      view: () => dreamView({ on: dream !== undefined, idleMinutes, model: dreamModel ? `${dreamModel.endpoint}:${dreamModel.model}` : `the judge model (${store.state().models.judge.endpoint}:${store.state().models.judge.model})`, ...(dream ? { status: dream.status } : {}), ...(dreamLog ? { log: dreamLog } : {}) }),
      undo: dreamLog ? async (change) => undoChange(await dreamLog.change(change), userOf, dreamLog) : dreamOff,
      undoPass: dreamLog ? async (trace) => ({ ok: true, message: await undoPass(trace, userOf, dreamLog) }) : dreamOff,
    },
  });

  /** A new person is asked what to call them before their first request runs. */
  const handle = async (message: Inbound): Promise<void> => {
    const named = await askName(userOf(message.channel.chatId), message);
    if (named.reply !== undefined) await channel.send(message.channel, named.reply, { replyTo: message.messageId });
    for (const inbound of named.handle) await gateway.handle(inbound);
  };

  const paired = owner !== undefined;
  const pairingReply = async (message: Inbound): Promise<void> => {
    const chatId = message.channel.chatId;
    await channel.send(message.channel, `Your chat id is ${chatId}. Put TELEGRAM_ALLOWED_CHAT_IDS=${chatId} in .env and restart Browsy. Until then I take no tasks.`);
  };
  const abort = new AbortController();
  // A reply holding a login is taken into the vault before CATScan's tap, the gateway or the log see it.
  const logins = vaults ? loginDesk({ store, control: runner, vaults, send: (to, text) => channel.send(to, text), remove: (chatId, messageId) => untracedTelegram.deleteMessage(chatId, messageId) }) : (next: typeof handle) => next;
  const inbound = logins(monitor.inbound(paired ? handle : pairingReply, store));
  const listening = channel.run(dream
      ? async (message) => {
          dream.wake();
          await inbound(message);
        }
      : inbound, abort.signal);

  const chosen = store.state().models;
  log(`Browsy is running. Panel: ${panel.url}`);
  log(`Browser: ${browser.name}. Lead model: ${chosen.lead.endpoint}:${chosen.lead.model}. Judge model: ${chosen.judge.endpoint}:${chosen.judge.model}.${config.workerModel ? ` Worker model: ${config.workerModel.endpoint}:${config.workerModel.model}.` : ''}`);
  log(paired ? 'Telegram: listening.' : 'Telegram: pairing mode. Message the bot to get your chat id.');
  log(watching ? 'Watch and fix: on.' : 'Watch and fix: off (set BROWSY_WATCH=on).');
  log(dream ? `Dream: on, after ${idleMinutes} idle minutes, on ${dreamModel ? `${dreamModel.endpoint}:${dreamModel.model}` : 'the judge model'}.` : 'Dream: off (set BROWSY_DREAM=on).');
  log(monitor.mode === 'on' ? `Monitoring: on. Read it at ${panel.url}/monitor or with: node scripts/monitor-report.ts last` : 'Monitoring: off (MONITOR=off).');
  log(db ? `Stores (user memory, events and tasks, recipes, watch files): Postgres (DATABASE_URL)${embedding ? '; recall by meaning on (text-embedding-3-large)' : '; recall by words'}.` : 'Stores: files under the data folder.');
  log(historyKey ? 'Conversation history: encrypted (BROWSY_HISTORY_KEY).' : 'Conversation history: stored as plain text. Set BROWSY_HISTORY_KEY to encrypt it (node scripts/history-key.ts makes one).');

  return {
    panelUrl: panel.url,
    store,
    idle: () => runner.idle(),
    async stop() {
      for (const task of store.state().tasks.values()) runner.stop(task.id);
      await runner.idle();
      abort.abort();
      await listening;
      gateway.dispose();
      for (const stop of stopWatching) stop();
      await panel.close();
      await monitor.stop();
      embedding?.stop();
      dream?.stop();
      stopWaking();
      await Promise.all(flushing.map((store) => store.flush()));
      await db?.close();
      unmark();
      if (live) markInFlight(0, env);
    },
  };
}
