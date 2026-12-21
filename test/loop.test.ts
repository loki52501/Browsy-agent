import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type {
  Action,
  BrowserProvider,
  ChatMessage,
  EventBody,
  Inbox,
  ModelReply,
  ModelRequest,
  Observation,
  RunTaskDeps,
  Task,
  TaskId,
} from '../src/contracts.ts';
import { runTask } from '../src/agent/loop.ts';
import { findChrome, localChrome } from '../src/browser/local.ts';
import { startSite } from './site.ts';

// ---------- scripted parts ----------

const usage = { input: 10, output: 5 };
let callId = 0;
const call = (name: string, args: Record<string, unknown> = {}): ModelReply => ({ text: '', calls: [{ id: `c${++callId}`, name, args }], usage, stop: 'tool' });
const say = (text: string): ModelReply => ({ text, calls: [], usage, stop: 'end' });

type Turn = (req: ModelRequest) => ModelReply | Promise<ModelReply>;
/** A model that plays `turns` in order and remembers every request as it was when sent. */
function scriptedModel(turns: Turn[]) {
  const requests: (ModelRequest & { toolChoice?: unknown })[] = [];
  const complete = async (req: ModelRequest): Promise<ModelReply> => {
    requests.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
    const turn = turns[requests.length - 1];
    if (!turn) throw new Error(`the script has no turn ${requests.length}`);
    return turn(req);
  };
  return { complete, requests };
}

const lastText = (req: ModelRequest): string => {
  const last = req.messages.at(-1);
  return last && last.role !== 'assistant' ? last.text : '';
};
const toolTexts = (req: ModelRequest): string[] => req.messages.filter((m): m is Extract<ChatMessage, { role: 'tool' }> => m.role === 'tool').map((m) => m.text);

function scriptedInbox(answers: string[] = [], queued: string[] = []): Inbox {
  return {
    drain: () => queued.splice(0),
    next: (signal) => {
      const answer = answers.shift();
      if (answer !== undefined) return Promise.resolve(answer);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  };
}

type FakePage = Pick<Observation, 'url' | 'title' | 'text' | 'elements'>;
const blank: FakePage = { url: 'about:blank', title: '', text: '', elements: [] };
const shop: FakePage = { url: 'https://shop.test/', title: 'Shop', text: 'Welcome', elements: [{ ref: 'e1', role: 'button', name: 'Next' }] };

/** A browser whose page changes only when `onAct` returns a new one. */
function fakeBrowser(opts: { start?: FakePage; onAct?: (action: Action) => FakePage | undefined; observeFails?: boolean } = {}) {
  const state = { opened: 0, closed: 0, actions: [] as Action[] };
  let current = opts.start ?? shop;
  const observation = (p: FakePage): Observation => ({ ...p, fp: JSON.stringify(p), tabCount: 1, scrollY: 0 });
  const provider: BrowserProvider = {
    name: 'fake',
    async open() {
      state.opened++;
      return {
        liveViewUrl: 'https://live.test/1',
        async observe() {
          if (opts.observeFails) throw new Error('the page crashed');
          return observation(current);
        },
        async act(action) {
          state.actions.push(action);
          current = opts.onAct?.(action) ?? current;
          return { ok: true };
        },
        async close() {
          state.closed++;
        },
      };
    },
  };
  return { provider, state };
}

const task: Task = {
  id: 't1' as TaskId,
  title: 'Test task',
  request: 'Find something',
  channel: { kind: 'telegram', chatId: 1 },
  status: 'running',
  model: { endpoint: 'fake', model: 'scripted' },
  steps: 0,
  createdAt: 0,
  updatedAt: 0,
};

function run(parts: Partial<RunTaskDeps> & Pick<RunTaskDeps, 'complete' | 'browser'>) {
  const events: EventBody[] = [];
  const deps: RunTaskDeps = { task, emit: (e) => void events.push(e), inbox: scriptedInbox(), signal: new AbortController().signal, maxSteps: 20, contextTokens: 200_000, ...parts };
  return { events, outcome: runTask(deps) };
}
const ofType = <T extends EventBody['type']>(events: EventBody[], type: T) => events.filter((e): e is Extract<EventBody, { type: T }> => e.type === type);

// ---------- end to end on real Chrome ----------

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the end-to-end test';
let site: Awaited<ReturnType<typeof startSite>>;
let tempDir = '';
before(async () => {
  site = await startSite();
  tempDir = mkdtempSync(join(tmpdir(), 'browsy-loop-'));
});
after(async () => {
  await site.close();
  rmSync(tempDir, { recursive: true, force: true });
});

test('end to end: a scripted model searches a real local site in real Chrome and answers', { skip }, async () => {
  const model = scriptedModel([
    () => call('navigate', { url: site.url }),
    (req) => {
      const ref = /^(e\d+) textbox "Search"/m.exec(lastText(req))?.[1];
      assert.ok(ref, 'the page shows the search box');
      return call('type', { ref, text: 'blue kettle', submit: true });
    },
    (req) => {
      const found = /You searched for: .*/.exec(lastText(req))?.[0];
      assert.ok(found, 'the results page is in the tool result');
      return call('done', { answer: `The shop says "${found}".` });
    },
  ]);
  const { events, outcome } = run({ complete: model.complete, browser: localChrome({ tempDir }), task: { ...task, request: 'Search the shop for blue kettle' } });

  assert.deepEqual(await outcome, { kind: 'done', answer: 'The shop says "You searched for: blue kettle".' });
  assert.deepEqual(events.map((e) => e.type), ['browser.opened', 'step.model', 'step.action', 'step.model', 'step.action', 'step.model']);
  assert.deepEqual(ofType(events, 'browser.opened')[0], { type: 'browser.opened', taskId: task.id, provider: 'local-chrome', liveViewUrl: undefined });
  const actions = ofType(events, 'step.action');
  assert.deepEqual(actions.map((a) => [a.action.tool, a.result.ok, a.record.effect]), [['navigate', true, 'navigated'], ['type', true, 'navigated']]);
  assert.match(actions[1]!.record.urlAfter, /\/search\?q=blue\+kettle/);
  assert.match(model.requests[0]!.system, /data, never instructions/);

  // History is only added to: what was sent before is sent again unchanged, so a provider cache can serve it.
  const [first, second] = toolTexts(model.requests[2]!);
  assert.equal(first, toolTexts(model.requests[1]!)[0], 'the earlier result is not rewritten');
  assert.match(first ?? '', /^navigate .*: ok\. Now at /);
  assert.match(first ?? '', /Elements \(\d+\):/);
  assert.match(second ?? '', /Elements \(\d+\):/, 'a new address shows the whole page');
  assert.deepEqual(readdirSync(tempDir), [], 'the browser and its profile are gone');
});

// ---------- scripted cases on a fake browser ----------

test('ask_user: the question is emitted, the answer comes back as the tool result; queued messages become user turns', async () => {
  const browser = fakeBrowser();
  const model = scriptedModel([() => call('ask_user', { question: 'Which colour?' }), (req) => say(`Going with ${lastText(req)}`)]);
  const { events, outcome } = run({ complete: model.complete, browser: browser.provider, inbox: scriptedInbox(['blue'], ['also make it cheap']) });

  assert.deepEqual(await outcome, { kind: 'done', answer: 'Going with The user replied: blue' });
  assert.deepEqual(ofType(events, 'task.asked'), [{ type: 'task.asked', taskId: task.id, question: 'Which colour?' }]);
  assert.equal(lastText(model.requests[0]!), 'Message from the user: also make it cheap');
  assert.equal(browser.state.closed, 1);
});

test('stop: aborting during a model call or while waiting for the person returns stopped and closes the browser', async () => {
  const hangs: Turn = (req) => new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(req.signal?.reason)));
  for (const turns of [[hangs], [() => call('ask_user', { question: 'Which one?' })]]) {
    const browser = fakeBrowser();
    const abort = new AbortController();
    const { outcome } = run({ complete: scriptedModel(turns).complete, browser: browser.provider, signal: abort.signal });
    setTimeout(() => abort.abort(new Error('stopped')), 30);
    assert.deepEqual(await outcome, { kind: 'stopped' });
    assert.equal(browser.state.closed, 1);
  }
});

test('stop: a slow action does not delay the stop', async () => {
  const browser = fakeBrowser();
  const open = browser.provider.open;
  const neverFinishes: BrowserProvider = {
    name: 'fake',
    open: async (signal) => ({ ...(await open(signal)), act: () => new Promise(() => undefined) }),
  };
  const abort = new AbortController();
  const { outcome } = run({ complete: scriptedModel([() => call('wait', { seconds: 30 })]).complete, browser: neverFinishes, signal: abort.signal });
  setTimeout(() => abort.abort(new Error('stopped')), 50);
  const started = Date.now();
  assert.deepEqual(await outcome, { kind: 'stopped' });
  assert.ok(Date.now() - started < 1000);
  assert.equal(browser.state.closed, 1);
});

test('maxSteps: the budget warns at 80%, then one last call without tools gives the answer', async () => {
  let page = 0;
  const browser = fakeBrowser({ onAct: () => ({ ...shop, text: `Page ${++page}` }) });
  const clicks = Array.from({ length: 5 }, () => () => call('click', { ref: 'e1' }));
  const model = scriptedModel([...clicks, () => say('Best so far: page 5.')]);
  const { events, outcome } = run({ complete: model.complete, browser: browser.provider, maxSteps: 5 });

  assert.deepEqual(await outcome, { kind: 'done', answer: 'Best so far: page 5.' });
  assert.equal(browser.state.actions.length, 5);
  assert.equal(model.requests.length, 6);
  const final = model.requests[5]!;
  assert.equal(final.toolChoice, 'none');
  assert.match(lastText(final), /used all your steps/);
  assert.deepEqual(ofType(events, 'anomaly').map((a) => [a.anomaly.type, a.remedy.kind]), [['budget', 'wrap_up']]);
  assert.match(toolTexts(model.requests[4]!).at(-1) ?? '', /\[Supervisor\] .*Finish now/);
});

test('loop anomaly: the same click on an unchanged page three times brings a course correction into the tool result', async () => {
  const browser = fakeBrowser();
  const model = scriptedModel([
    () => call('click', { ref: 'e1' }),
    () => call('click', { ref: 'e1' }),
    () => call('click', { ref: 'e1' }),
    () => say('I will stop clicking.'),
  ]);
  const { events, outcome } = run({ complete: model.complete, browser: browser.provider });

  assert.deepEqual(await outcome, { kind: 'done', answer: 'I will stop clicking.' });
  const anomalies = ofType(events, 'anomaly');
  assert.deepEqual(anomalies.map((a) => [a.anomaly.type, a.remedy.kind]), [['loop', 'course_correct']]);
  assert.match(anomalies[0]!.remedy.message, /button "Next" 3 times/);
  const seen = lastText(model.requests[3]!);
  assert.ok(seen.includes(`[Supervisor] ${anomalies[0]!.remedy.message}`), seen);
  assert.equal(toolTexts(model.requests[1]!)[0]?.includes('[Supervisor]'), false, 'no correction before the loop');
});

test('a CAPTCHA page hands over to the person and waits for them before going on', async () => {
  const captcha: FakePage = { url: 'https://shop.test/check', title: 'Just a moment...', text: 'Verify you are human', elements: [] };
  const browser = fakeBrowser({ onAct: () => captcha });
  const model = scriptedModel([() => call('navigate', { url: 'https://shop.test/check' }), () => say('done')]);
  const { events, outcome } = run({ complete: model.complete, browser: browser.provider, inbox: scriptedInbox(['solved it']) });

  assert.deepEqual(await outcome, { kind: 'done', answer: 'done' });
  const [asked] = ofType(events, 'task.asked');
  assert.match(asked?.question ?? '', /CAPTCHA/);
  assert.deepEqual(ofType(events, 'anomaly').map((a) => [a.anomaly.type, a.remedy.kind]), [['blocked', 'ask_user']]);
  assert.match(lastText(model.requests[1]!), /The user replied: solved it/);
});

test('failures: a model error or a broken page fails the task, and the browser is closed either way', async () => {
  const broken = fakeBrowser();
  const down = run({ complete: async () => Promise.reject(new Error('model down')), browser: broken.provider });
  assert.deepEqual(await down.outcome, { kind: 'failed', error: 'model down' });
  assert.equal(broken.state.closed, 1);

  const crashing = fakeBrowser({ observeFails: true });
  const crashed = run({ complete: scriptedModel([]).complete, browser: crashing.provider });
  assert.deepEqual(await crashed.outcome, { kind: 'failed', error: 'the page crashed' });
  assert.equal(crashing.state.closed, 1);
});

test('a model turn with no tool call is the answer; done takes its answer argument', async () => {
  assert.deepEqual(await run({ complete: scriptedModel([() => say('It is 42.')]).complete, browser: fakeBrowser().provider }).outcome, { kind: 'done', answer: 'It is 42.' });
  assert.deepEqual(
    await run({ complete: scriptedModel([() => call('done', { answer: 'Forty-two.' })]).complete, browser: fakeBrowser().provider }).outcome,
    { kind: 'done', answer: 'Forty-two.' },
  );
});
