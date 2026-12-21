// End to end on the local test site in real Chrome: an orchestrator, a subordinate and a worker built from
// the Agent class, a scripted model for each, and a checker that reads the worker's page fresh.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BrowsyAgent } from '../src/agent/agent.ts';
import { renderObservation } from '../src/agent/tools.ts';
import { findChrome, localChrome } from '../src/browser/local.ts';
import type { Action, FinishedTurn, Tool } from '../src/contracts.ts';
import { call, outputs, say, scripted, spec, tool } from './agentKit.ts';
import { startSite } from './site.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the end-to-end test';
let site: Awaited<ReturnType<typeof startSite>>;
let tempDir = '';
before(async () => {
  site = await startSite();
  tempDir = mkdtempSync(join(tmpdir(), 'browsy-agent-site-'));
});
after(async () => {
  await site.close();
  rmSync(tempDir, { recursive: true, force: true });
});

/** A browser tool for the test: one action on the session's browser, answered with the page afterwards. */
const pageTool = (name: string, toAction: (args: Record<string, unknown>) => Action): Tool =>
  tool(
    name,
    async (args, ctx) => {
      assert.ok(ctx.browser, 'a worker with browser tools has a browser');
      const result = await ctx.browser.act(toAction(args));
      return result.ok ? { kind: 'ok', output: renderObservation(await ctx.browser.observe()) } : { kind: 'error', errorClass: result.errorClass, message: result.message };
    },
    { family: 'browser', levels: ['worker'] },
  );

test('three levels on the local site: the worker searches in real Chrome, its checked answer comes up through both waits', { skip }, async () => {
  const team = (action: string, args: Record<string, unknown> = {}) => call('team', { action, ...args });
  const navigate = pageTool('navigate', (args) => ({ tool: 'navigate', url: String(args.url) }));
  const type = pageTool('type', (args) => ({ tool: 'type', ref: String(args.ref), text: String(args.text), submit: true }));
  const checked: FinishedTurn[] = [];
  const workerModel = scripted([
    () => call('navigate', { url: site.url }),
    (req) => {
      const ref = /^(e\d+) textbox "Search"/m.exec(outputs(req).at(-1) ?? '')?.[1];
      assert.ok(ref, 'the page read shows the search box');
      return call('type', { ref, text: 'blue kettle' });
    },
    () => say('I searched.'),
    (req) => say(`The shop says "${/You searched for: .*/.exec(outputs(req).at(-1) ?? '')?.[0]}".`),
  ]);
  const worker = new BrowsyAgent(spec({ name: 'worker', tools: [navigate, type], model: workerModel }), {
    outcome: {
      rubric: 'Quotes what the shop says.',
      maxTries: 2,
      evaluate: async (turn) => (checked.push(turn), turn.answer.includes('You searched for') ? { verdict: 'pass', feedback: '' } : { verdict: 'needs_revision', feedback: 'Quote the page.' }),
    },
  });
  const subordinateModel = scripted([() => team('start', { agent: 'worker', name: 'search', task: 'Search the shop for blue kettle' }), () => team('wait'), (req) => say(outputs(req).at(-1) ?? '')]);
  const subordinate = new BrowsyAgent(spec({ name: 'subordinate', level: 'subordinate', team: { on: true, atOnce: 2 }, tools: [navigate, type], model: subordinateModel }), { members: [worker] });
  const orchestratorModel = scripted([() => team('start', { agent: 'subordinate', name: 'kettles', task: 'Find blue kettles' }), () => team('wait'), (req) => say(outputs(req).at(-1) ?? '')]);
  const orchestrator = new BrowsyAgent(spec({ name: 'orchestrator', level: 'orchestrator', team: { on: true, atOnce: 2 }, model: orchestratorModel }), { members: [subordinate] });

  const root = orchestrator.start('Does the shop have blue kettles?', { browser: localChrome({ tempDir }) });

  assert.deepEqual(await root.result(), { kind: 'done', answer: '/root/kettles [done] /root/kettles/search [done] The shop says "You searched for: blue kettle".' });
  assert.deepEqual(subordinateModel.requests[0]!.tools.map((t) => t.name), ['team'], 'the browser tools are the worker\'s only');
  assert.deepEqual(checked.map((turn) => [turn.request, turn.answer]), [
    ['Search the shop for blue kettle', 'I searched.'],
    ['Search the shop for blue kettle', 'The shop says "You searched for: blue kettle".'],
  ]);
  assert.match(checked[0]?.page?.url ?? '', /\/search\?q=blue\+kettle/);
  assert.match(checked[0]?.page?.text ?? '', /You searched for: blue kettle/);
  assert.deepEqual(readdirSync(tempDir), [], 'the one browser the run opened, the worker\'s, is closed and its profile gone');
});
