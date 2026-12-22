// Every span says where it ran: the run's root names the service's host, a worker's browser steps
// and the browser's own commands name the Notte session, and a tool span names the model call id
// that asked for it.
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { BrowsyAgent } from '../src/agent/agent.ts';
import type { BrowserProvider } from '../src/contracts.ts';
import { createMonitor } from '../src/monitor/index.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { call, navigateTool, say, scripted, spec } from './agentKit.ts';

test('the root names the service host, browser spans the Notte session, a tool span its call id', async (t) => {
  const monitor = await createMonitor({ env: { MONITOR: 'on', BROWSY_HOST_LABEL: 'AWS t3.medium test' }, dataDir: tmpdir(), store: createMemoryTelemetry(), codeVersion: 't' });
  t.after(() => monitor.stop());
  const provider: BrowserProvider = {
    name: 'notte',
    async open() {
      return {
        sessionId: 'sess-1234abcd',
        async observe() {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return { url: 'https://shop.test/', title: 'Shop', text: 'Shop', elements: [], fp: 'a', tabCount: 1, scrollY: 0 };
        },
        async act() {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return { ok: true };
        },
        async close() {},
      };
    },
  };
  const browser = monitor.browser(provider);
  const worker = new BrowsyAgent(spec({ model: scripted([() => call('navigate', { url: 'https://shop.test/' }), () => say('done')]), tools: [navigateTool()] }), { telemetry: monitor.telemetry });
  const session = monitor.telemetry.inTrace('where-1', async () => worker.start('look', { browser }));
  await (await session).result();
  await monitor.flush();
  const spans = await monitor.store!.listSpans('where-1');
  const root = spans.find((s) => s.parentSpanId === null);
  assert.equal(root?.attrs.where, 'service:AWS t3.medium test');
  const opened = spans.find((s) => s.kind === 'engine' && s.name === 'open');
  assert.deepEqual([opened?.attrs.where, opened?.attrs.sessionId], ['notte:sess-1234abcd', 'sess-1234abcd']);
  const step = spans.find((s) => s.kind === 'tool' && s.name === 'navigate');
  assert.equal(step?.attrs.where, 'notte:sess-1234abcd');
  assert.match(String(step?.attrs.callId), /\S/, 'the call id the model gave');
  assert.ok(spans.filter((s) => s.kind === 'engine' && (s.name === 'act' || s.name === 'observe')).every((s) => s.attrs.where === 'notte:sess-1234abcd'));
});
