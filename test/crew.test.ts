// The crew a request runs on: an orchestrator with the team tool and no browser, a subordinate the same,
// and workers with the browser tools. Built from the real tool registry, driven by a scripted model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCrew } from '../src/agent/crew.ts';
import type { FinishedTurn } from '../src/contracts.ts';
import { siteNotesFrom } from '../src/recipes/notes.ts';
import { coreRegistry } from '../src/tools/index.ts';
import { call, fakeBrowser, outputs, say, scriptedBy } from './agentKit.ts';

const team = (action: string, args: Record<string, unknown> = {}) => call('team', { action, ...args });

test('the orchestrator and a subordinate get the team and no browser; a worker gets the browser and no team; the checker reads the orchestrator\'s answer', async () => {
  const model = scriptedBy({
    'Find kettles': [() => team('start', { agent: 'subordinate', name: 'shop', task: 'search the shop' }), () => team('wait'), (req) => say(outputs(req).at(-1) ?? '')],
    'search the shop': [() => team('start', { agent: 'worker', name: 'kettles', task: 'look for kettles' }), () => team('wait'), () => say('two kettles')],
    'look for kettles': [() => say('two kettles on the shelf')],
  });
  const checked: FinishedTurn[] = [];
  const browser = fakeBrowser();
  const crew = createCrew({
    tools: coreRegistry({ filesDir: '/nonexistent' }),
    model,
    outcome: { rubric: 'any', maxTries: 2, evaluate: async (turn) => (checked.push(turn), { verdict: 'pass', feedback: '' }) },
    notes: 'The person is called Loki.',
  });

  const session = crew.start('Find kettles', { browser: browser.provider });
  assert.deepEqual(await session.result(), { kind: 'done', answer: '/root/shop [done] two kettles' });

  const offered = (task: string) => model.requests[task]?.[0]?.tools.map((tool) => tool.name) ?? [];
  assert.deepEqual(offered('Find kettles'), ['ask_user', 'hand_over', 'read_file', 'team']);
  assert.deepEqual(offered('search the shop'), ['ask_user', 'hand_over', 'read_file', 'team']);
  const workerTools = offered('look for kettles');
  assert.ok(['navigate', 'click', 'type', 'read_page', 'actions', 'run_js', 'ask_user', 'read_file'].every((name) => workerTools.includes(name)), workerTools.join(' '));
  assert.ok(!workerTools.includes('team'));
  assert.equal(browser.state.opened, 1, 'only the worker opens a browser');

  assert.deepEqual(checked.map((turn) => [turn.request, turn.answer]), [['Find kettles', '/root/shop [done] two kettles']]);
  for (const task of Object.keys(model.requests)) assert.match(model.requests[task]?.[0]?.instructions ?? '', /The person is called Loki\.$/);
  assert.match(model.requests['Find kettles']?.[0]?.instructions ?? '', /^You are Browsy, the orchestrator/);
});

test('the orchestrator can put a worker straight on a small request, with no subordinate between', async () => {
  const model = scriptedBy({
    'What is on the page?': [() => team('start', { agent: 'worker', name: 'reader', task: 'read the page' }), () => team('wait'), () => say('It says Welcome.')],
    'read the page': [() => say('Welcome')],
  });
  const session = createCrew({ tools: coreRegistry({ filesDir: '/nonexistent' }), model }).start('What is on the page?', { browser: fakeBrowser().provider });
  assert.deepEqual(await session.result(), { kind: 'done', answer: 'It says Welcome.' });
  assert.deepEqual(session.children().map((child) => [child.path, child.level]), [['/root/reader', 'worker']]);
});

test('BROWSY_WORKER_MODEL: workers run on the worker model; the fresh worker after one was stuck twice runs on the lead model', async () => {
  const lead = scriptedBy({
    'Find kettles': [
      () => team('start', { agent: 'worker', name: 'a', task: 'Search A' }),
      () => team('wait'),
      () => team('message', { name: 'a', text: 'Use the search box.' }),
      () => team('wait'),
      () => team('start', { agent: 'worker', name: 'b', task: 'Search B' }),
      () => team('wait', { names: ['b'] }),
      (req) => say(outputs(req).at(-1) ?? ''),
    ],
    'Search B': [() => say('two kettles')],
  });
  const stuck = () => call('stuck', { what: 'Search does nothing.', tried: 'everything' });
  const cheap = scriptedBy({ 'Search A': [stuck, stuck] });
  const session = createCrew({ tools: coreRegistry({ filesDir: '/nonexistent' }), model: lead, workerModel: cheap }).start('Find kettles', { browser: fakeBrowser().provider });
  assert.deepEqual(await session.result(), { kind: 'done', answer: '/root/b [done] two kettles' });
  assert.deepEqual(Object.keys(cheap.requests), ['Search A'], 'the first worker ran on the worker model');
  assert.equal(cheap.requests['Search A']?.length, 2);
  assert.deepEqual(Object.keys(lead.requests).sort(), ['Find kettles', 'Search B'], 'the fresh worker ran on the lead model');
});

test('a worker sent to amctheatres.com is told it queues automated browsers and to use another source for showtimes first', async () => {
  const model = scriptedBy({
    'Showtimes': [() => team('start', { agent: 'worker', name: 'amc', task: 'Showtimes for Dune at https://www.amctheatres.com/movie-theatres/x' }), () => team('wait'), () => say('7 pm')],
    'Showtimes for Dune at https://www.amctheatres.com/movie-theatres/x': [() => say('7 pm')],
  });
  const crew = createCrew({ tools: coreRegistry({ filesDir: '/nonexistent' }), model, siteNotes: siteNotesFrom(() => []) });
  await crew.start('Showtimes', { browser: fakeBrowser().provider }).result();
  const instructions = model.requests['Showtimes for Dune at https://www.amctheatres.com/movie-theatres/x']?.[0]?.instructions ?? '';
  assert.match(instructions, /On amctheatres\.com: It puts automated browsers in a queue or a "verify you are human" check\. For showtimes, use another source first/);
  assert.doesNotMatch(model.requests['Showtimes']?.[0]?.instructions ?? '', /amctheatres/, 'the orchestrator is not told');
});
