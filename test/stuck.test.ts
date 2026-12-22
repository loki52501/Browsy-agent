// A stuck worker: it says so (or the supervisor finds it), it is held with its browser open, the
// orchestrator investigates without touching the page and sends one precise instruction; stuck again,
// a fresh worker; that one stuck too, the person.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowsyAgent } from '../src/agent/agent.ts';
import { stuckTool } from '../src/agent/team.ts';
import type { Action, BrowserProvider, ToolResult } from '../src/contracts.ts';
import { call, navigateTool, outputs, say, scripted, scriptedBy, spec, tool, userTexts } from './agentKit.ts';

const team = (action: string, args: Record<string, unknown> = {}) => call('team', { action, ...args });
const on = { on: true, atOnce: 4 } as const;

/** A browser that records every action it is asked for, and can be made to vanish. */
function recordingBrowser() {
  const acts: Action['tool'][] = [];
  const state = { gone: false, observed: 0 };
  const provider: BrowserProvider = {
    name: 'recording',
    async open() {
      return {
        async observe() {
          if (state.gone) throw new Error('disconnected');
          state.observed++;
          return { url: 'https://fly.test/', title: 'Fly', text: 'Find flights', elements: [{ ref: 'e1', role: 'button', name: 'Search' }], fp: 'same', tabCount: 1, scrollY: 0 };
        },
        async act(action) {
          acts.push(action.tool);
          if (action.tool === ('screenshot' as Action['tool'])) return { ok: true, data: { mime: 'image/png', base64: 'iVBOR', width: 1, height: 1, region: { x: 0, y: 0, width: 1, height: 1 } } } as never;
          if (action.tool === ('html' as Action['tool'])) return { ok: true, data: { html: '<button>Search</button>', url: 'https://fly.test/', title: 'Fly', scrolls: 0 } } as never;
          return { ok: true };
        },
        async close() {},
      };
    },
  };
  return { provider, acts, state };
}

test('a worker that says it is stuck is held; the orchestrator investigates without touching the page and its instruction gets the worker going', async () => {
  const browser = recordingBrowser();
  const workerModel = scripted([
    () => call('navigate', { url: 'https://fly.test/' }),
    () => call('stuck', { what: 'Search does nothing.', tried: 'pressed Search twice' }),
    (req) => say(`Done as told: ${userTexts(req).at(-1)}`),
  ]);
  const worker = new BrowsyAgent(spec({ name: 'worker', level: 'worker', tools: [navigateTool(), stuckTool()], model: workerModel }));
  let actsBeforeLook = 0;
  const orchestratorModel = scripted([
    () => team('start', { agent: 'worker', name: 'search', task: 'Search flights' }),
    () => team('wait'),
    () => {
      actsBeforeLook = browser.acts.length;
      return team('investigate', { name: 'search' });
    },
    () => team('message', { name: 'search', text: 'Type the city into From first, then pick it from the list.' }),
    () => team('wait'),
    (req) => say(outputs(req).at(-1)!),
  ]);
  const orchestrator = new BrowsyAgent(spec({ name: 'orchestrator', level: 'orchestrator', team: on, model: orchestratorModel }), { members: [worker] });
  const root = orchestrator.start('Find flights', { browser: browser.provider });
  const result = await root.result();

  const waited = outputs(orchestratorModel.requests[2]!).at(-1)!;
  assert.match(waited, /\/root\/search \[working\] STUCK \(report 1, it said so\) at https:\/\/fly\.test\/: Search does nothing\. Tried: pressed Search twice\./);
  assert.match(waited, /\/root\/search: Investigate it, then message it one precise instruction\./);
  const looked = orchestratorModel.requests[3]!.items.flatMap((i) => (i.kind === 'tool_result' ? [i.result] : [])).at(-1) as Extract<ToolResult, { kind: 'ok' }>;
  assert.match(looked.output, /button "Search"/, 'the page as the worker reads it');
  assert.equal(((looked.data as { images?: unknown[] }).images ?? []).length, 1, 'with a screenshot');
  assert.deepEqual(browser.acts.slice(actsBeforeLook, actsBeforeLook + 2).sort(), ['html', 'screenshot'], 'the look only read the page');
  assert.ok(!browser.acts.slice(actsBeforeLook).some((a) => a === 'click' || a === 'type' || a === 'navigate'), 'nothing on the page was changed');
  assert.deepEqual(result, { kind: 'done', answer: '/root/search [done] Done as told: Type the city into From first, then pick it from the list.' });
});

test('stuck again after the instruction: a fresh worker, the stuck one stopped; that one stuck too: the person, enforced', async () => {
  const browser = recordingBrowser();
  const stuckOnce = (what: string) => () => call('stuck', { what, tried: 'everything' });
  const workers = scriptedBy({
    'Search A': [() => call('navigate', { url: 'https://fly.test/' }), stuckOnce('Search does nothing.'), stuckOnce('Still nothing.')],
    'Search B': [() => call('navigate', { url: 'https://fly.test/' }), stuckOnce('Nothing here either.')],
  });
  const worker = new BrowsyAgent(spec({ name: 'worker', level: 'worker', tools: [navigateTool(), stuckTool()], model: workers }));
  const orchestratorModel = scripted([
    () => team('start', { agent: 'worker', name: 'a', task: 'Search A' }),
    () => team('wait'),
    () => team('message', { name: 'a', text: 'Pick the city from the list first.' }),
    () => team('wait'),
    () => team('message', { name: 'a', text: 'Try again.' }),
    () => team('start', { agent: 'worker', name: 'b', task: 'Search B' }),
    () => team('wait', { names: ['b'] }),
    () => team('message', { name: 'b', text: 'Try again.' }),
    () => team('start', { agent: 'worker', name: 'c', task: 'Search B' }),
    () => call('ask_user', { question: 'Search does not work for me on fly.test. Can you check?' }),
    () => say('Asked the person.'),
  ]);
  const askUser = tool('ask_user', () => ({ kind: 'ok', output: 'The person will look.' }), { levels: ['orchestrator'] });
  const orchestrator = new BrowsyAgent(spec({ name: 'orchestrator', level: 'orchestrator', team: on, tools: [askUser], model: orchestratorModel }), { members: [worker] });
  const root = orchestrator.start('Find flights', { browser: browser.provider });
  assert.deepEqual(await root.result(), { kind: 'done', answer: 'Asked the person.' });

  const out = (n: number) => outputs(orchestratorModel.requests[n]!).at(-1)!;
  assert.match(out(4), /STUCK \(report 2, it said so\)[\s\S]*\/root\/a: It was stuck again after your instruction: start a fresh worker/);
  assert.match(out(5), /^fresh_worker: \/root\/a was stuck again after your instruction\./, 'a second instruction to the same worker is refused');
  assert.equal(out(6), 'later /root/b');
  assert.match(out(7), /\/root\/b \[working\] STUCK \(report 1[\s\S]*\/root\/b: It is the fresh worker started after another was stuck: ask the person with ask_user/);
  assert.match(out(8), /^ask_the_person: \/root\/b is the fresh worker after another was stuck, and it is stuck too\./);
  assert.match(out(9), /^ask_the_person: \/root\/b was the fresh worker after another was stuck, and it is stuck too\. Ask the person with ask_user instead of starting another\./);
  const a = root.children().find((c) => c.path === '/root/a')!;
  assert.deepEqual(await a.result(), { kind: 'stopped', by: 'you' }, 'the stuck worker was stopped when the fresh one started');
});

test('the supervisor holds a worker that keeps doing nothing for its parent, instead of stopping it', async () => {
  const fix = 'Use the Search button under the form.';
  const workerModel = scripted(Array.from({ length: 40 }, () => (req: Parameters<Parameters<typeof scripted>[0][number]>[0]) => (userTexts(req).some((t) => t === fix) ? say('Searched with the other button.') : call('click', { ref: 'e1' }))));
  const click = tool('click', (): ToolResult => ({ kind: 'error', errorClass: 'stale_ref', message: 'e1 is gone' }));
  const worker = new BrowsyAgent(spec({ name: 'worker', level: 'worker', tools: [click, stuckTool()], model: workerModel }));
  const orchestratorModel = scripted([
    () => team('start', { agent: 'worker', name: 'search', task: 'Search flights' }),
    () => team('wait'),
    () => team('message', { name: 'search', text: fix }),
    () => team('wait'),
    (req) => say(outputs(req).at(-1)!),
  ]);
  const orchestrator = new BrowsyAgent(spec({ name: 'orchestrator', level: 'orchestrator', team: on, model: orchestratorModel }), { members: [worker] });
  const result = await orchestrator.start('Find flights').result();
  assert.match(outputs(orchestratorModel.requests[2]!).at(-1)!, /STUCK \(report 1, the supervisor found it\) at no page: The supervisor stopped me: my last steps changed nothing\. Tried: click \(failed\), [a-z]+; click \(failed\), none/);
  assert.deepEqual(result, { kind: 'done', answer: '/root/search [done] Searched with the other button.' });

  // With no parent there is nobody to wait for: stopped as stuck, as before.
  const alone = new BrowsyAgent(spec({ model: scripted(Array.from({ length: 30 }, () => () => call('click', { ref: 'e1' }))), tools: [click] })).start('click it');
  assert.deepEqual(await alone.result(), { kind: 'stopped', by: 'stuck' });
});

test('a held worker keeps its browser alive; when the browser goes anyway, the report says so', async () => {
  const browser = recordingBrowser();
  const workerModel = scripted([() => call('navigate', { url: 'https://fly.test/' }), () => call('stuck', { what: 'x', tried: 'y' }), () => say('ok')]);
  const worker = new BrowsyAgent(spec({ name: 'worker', level: 'worker', tools: [navigateTool(), stuckTool()], model: workerModel }), { keepAliveMs: 20 });
  const orchestratorModel = scripted([
    () => team('start', { agent: 'worker', name: 'search', task: 'Search flights' }),
    () => team('wait'),
    async () => {
      const seen = browser.state.observed;
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.ok(browser.state.observed > seen, 'it looked at its page while held');
      browser.state.gone = true;
      await new Promise((resolve) => setTimeout(resolve, 80));
      return team('list');
    },
    () => team('interrupt', { name: 'search' }),
    () => say('done'),
  ]);
  const orchestrator = new BrowsyAgent(spec({ name: 'orchestrator', level: 'orchestrator', team: on, model: orchestratorModel }), { members: [worker] });
  await orchestrator.start('Find flights', { browser: browser.provider }).result();
  assert.match(outputs(orchestratorModel.requests[3]!).at(-1)!, /Its browser has gone: Notte closed it/);
});
