// The default rules against the real browser tools: the arguments a rule makes from a member's documented
// input must pass that tool's own check. Runs once src/tools is in the same tree as src/models.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Tool } from '../src/contracts.ts';
import { BROWSER_RULES, TAB_RULES } from '../src/models/claudeBrowser.ts';
import { ClaudeModel } from '../src/models/claudeModel.ts';
import { fakeKey } from './modelFake.ts';

const toolsModule = new URL('../src/tools/browser.ts', import.meta.url);
const skip = existsSync(fileURLToPath(toolsModule)) ? false : 'src/tools is not in this tree yet';

const ref = { type: 'ref', ref: 'e3' };
const point = { type: 'coordinate', x: 10, y: 20 };
/** Inputs in the forms the browser use tool's page gives for each member. */
const SAMPLES: Record<string, Record<string, unknown>[]> = {
  navigate: [{ url: 'https://example.com' }, { url: 'back' }],
  screenshot: [{}],
  zoom: [{ region: [0, 0, 100, 50] }],
  left_click: [{ target: ref }, { target: point, modifiers: 'shift' }, { target: ref, tab_id: 't2' }],
  right_click: [{ target: point }],
  middle_click: [{ target: ref }],
  double_click: [{ target: ref }],
  triple_click: [{ target: point }],
  hover: [{ target: ref }, { target: point }],
  left_click_drag: [{ from: point, target: { type: 'coordinate', x: 50, y: 60 } }],
  scroll: [
    { target: point, scroll_direction: 'down' },
    { target: point, scroll_direction: 'left', scroll_amount: 5 },
  ],
  type: [{ text: 'hello' }],
  key: [{ text: 'Enter' }, { text: 'ctrl+a' }, { text: 'Backspace', repeat: 3 }],
  wait: [{ duration: 2 }],
  read_page: [{}, { filter: 'interactive', depth: 5 }],
  find: [{ query: 'search' }],
  get_page_text: [{}],
  form_input: [
    { target: ref, value: 'Goa' },
    { target: ref, value: true },
    { target: ref, value: 3 },
  ],
  file_upload: [{ target: ref, paths: ['ticket.pdf'] }],
  javascript_exec: [{ text: 'document.title' }],
  new_tab: [{}],
  list_tabs: [{}],
  switch_tab: [{ tab_id: 't2' }],
  close_tab: [{ tab_id: 't2' }],
};

test('claude: every rule makes arguments that the real browser tool accepts', { skip }, async () => {
  const { browserTools } = await import(toolsModule.href);
  const tools: Tool[] = browserTools({ filesDir: fileURLToPath(new URL('.', import.meta.url)) });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const rule of [...BROWSER_RULES, ...TAB_RULES]) {
    const tool = byName.get(rule.tool);
    assert.ok(tool, `the ${rule.member} rule names a tool, "${rule.tool}", that exists`);
    const samples = SAMPLES[rule.member];
    assert.ok(samples, `there is a sample input for ${rule.member}`);
    for (const input of samples) {
      const args = rule.args(input);
      assert.deepEqual(tool.check(args, { level: 'worker' }), { ok: true }, `${rule.member} ${JSON.stringify(input)} as ${rule.tool} ${JSON.stringify(args)}`);
    }
  }

  const [toolset, ...plain] = new ClaudeModel({ apiKey: fakeKey(), model: 'claude-opus-5-5' }).present(tools) as any[];
  assert.equal(toolset.type, 'browser_toolset_20260801');
  assert.deepEqual(
    plain.map((entry) => entry.name),
    ['tabs', 'actions'],
    'only these two browser tools are left to be offered as plain tools',
  );
});
