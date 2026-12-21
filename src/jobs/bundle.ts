// The workspace a tool job hands Claude Code: the brief, the shapes a learned tool works with, an
// example tool, the evidence, and a harness that runs the tool against the test browser. The CDP
// files are ours, sent as they are: Node in the image runs TypeScript without a build. Nothing in
// it is secret; the sign-in token never enters the bundle.
import { readFileSync } from 'node:fs';

export type ToolJobSpec = {
  id: string;
  /** The host the tool works on, such as the-internet.herokuapp.com. */
  site: string;
  /** Lower case with underscores. */
  toolName: string;
  /** What the tool must do, in plain words. */
  goal: string;
  /** Where the tool's test starts. */
  startUrl: string;
  /** What went wrong before, when a flag raised the job: the run as text. */
  evidence?: string;
};

const SRC = new URL('../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, SRC), 'utf8');
const BROWSER_FILES = ['cdp.ts', 'session.ts', 'pointer.ts', 'inpage.ts', 'keys.ts', 'page.ts'];

/** The lines of contracts.ts from `start` up to the next blank line after it. */
function excerpt(source: string, start: string): string {
  const from = source.indexOf(start);
  if (from < 0) throw new Error(`contracts.ts has no "${start}"`);
  const rest = source.slice(from);
  const end = rest.search(/\n\s*\n/);
  return end < 0 ? rest : rest.slice(0, end);
}

const EXAMPLE = `// A learned tool for a test shop: type into its search box, submit, return the results page.
const refOf = async (browser, role, name) => {
  const element = (await browser.observe()).elements.find((e) => e.role === role && e.name === name);
  if (!element) throw new Error('There is no ' + role + ' "' + name + '" on the page.');
  return element.ref;
};
const act = async (browser, action) => {
  const result = await browser.act(action);
  if (!result.ok) throw new Error(result.errorClass + ': ' + result.message);
};
export default {
  check(args) {
    return typeof args.search === 'string' ? { ok: true } : { ok: false, message: 'search is needed.' };
  },
  async run(args, ctx) {
    const browser = ctx.browser;
    if (!browser) return { kind: 'error', errorClass: 'no_browser', message: 'This tool needs a browser.' };
    try {
      await act(browser, { tool: 'navigate', url: 'https://shop.example/' });
      await act(browser, { tool: 'type', ref: await refOf(browser, 'textbox', 'Search'), text: String(args.search), submit: true });
      const page = await browser.observe();
      return { kind: 'ok', output: page.title + '\\n' + page.text };
    } catch (err) {
      return { kind: 'error', errorClass: 'step_failed', message: String((err && err.message) || err) };
    }
  },
};
`;

const HARNESS = `// Runs out/tool.mjs against the test browser the way Browsy's own test will: open the test's
// start address, check and run the tool with the test's inputs, then look for the success text.
//   node harness/test.ts
import { readFileSync } from 'node:fs';
import { cdpSession } from './browser/session.ts';

const spec = JSON.parse(readFileSync(new URL('../out/tool.json', import.meta.url), 'utf8'));
const tool = (await import(new URL('../out/tool.mjs', import.meta.url).href + '?' + Date.now())).default;
const cdpUrl = process.env.TEST_CDP_URL;
if (!cdpUrl) throw new Error('TEST_CDP_URL is not set');
const browser = await cdpSession({ cdpUrl });
try {
  const opened = await browser.act({ tool: 'navigate', url: spec.test.startUrl });
  if (!opened.ok) throw new Error('could not open ' + spec.test.startUrl + ': ' + opened.message);
  const ctx = { session: 'harness', path: '/harness', level: 'worker', signal: new AbortController().signal, browser };
  const checked = tool.check ? tool.check(spec.test.inputs, ctx) : { ok: true };
  if (!checked.ok) throw new Error('check refused the test inputs: ' + checked.message);
  const result = await tool.run(spec.test.inputs, ctx);
  const page = await browser.observe();
  const seen = page.url + '\\n' + page.title + '\\n' + page.text;
  const passed = result.kind === 'ok' && seen.includes(spec.test.success);
  console.log(JSON.stringify({ passed, result: result.kind, url: page.url, title: page.title, success: spec.test.success }));
  process.exitCode = passed ? 0 : 1;
} finally {
  await browser.close();
}
`;

function brief(job: ToolJobSpec, contracts: string): string {
  return `# Tool job ${job.id}

Write one learned tool for Browsy, a browser agent. The tool runs inside Browsy's worker and drives a browser through two calls only.

## The tool

- Site: ${job.site}
- Name: ${job.toolName}
- What it must do: ${job.goal}
- Its test starts at: ${job.startUrl}

## What you write

1. \`out/tool.mjs\`: an ES module whose default export is \`{ check(args, ctx), run(args, ctx) }\`. See \`examples/search_shop.mjs\`.
   - \`check\` returns \`{ ok: true }\` or \`{ ok: false, message }\` for bad inputs.
   - \`run\` returns \`{ kind: 'ok', output: string }\` or \`{ kind: 'error', errorClass, message }\`.
   - Use only \`ctx.browser.observe()\` and \`ctx.browser.act(action)\`. Find elements by role and name in \`observe().elements\`; refs change after every page change.
   - No imports, no require, no fetch, no process, no eval. Do not pay, type passwords, send messages, delete anything, or open any site but ${job.site}. Browsy refuses tool code that does any of these, even in a comment or a string.
2. \`out/tool.json\`: \`{ "name": "${job.toolName}", "description": "...", "inputs": <JSON Schema of the args object>, "test": { "startUrl": "${job.startUrl}", "inputs": {...}, "success": "text the final page shows when the tool worked" } }\`.
3. \`out/summary.md\`: a few lines on what the tool does and how you tested it.

## How to test

Run \`node harness/test.ts\`. It connects to a real browser, opens the test's start address, runs your tool with the test's inputs, and prints \`passed: true\` when the success text is on the final page. Browsy runs the same test three times in fresh browsers before any agent may use the tool. Finish when it passes.

## The shapes

\`\`\`ts
${contracts}
\`\`\`
${job.evidence ? `\n## What went wrong before\n\n${job.evidence}\n` : ''}`;
}

/** Path inside the job folder to file text. */
export function buildBundle(job: ToolJobSpec): Map<string, string> {
  const contracts = read('contracts.ts');
  const shapes = ['export type PageElement', 'export type Observation', 'export type Action =', 'export type ActResult', 'export interface BrowserSession'].map((start) => excerpt(contracts, start)).join('\n\n');
  const files = new Map<string, string>([
    ['BRIEF.md', brief(job, shapes)],
    ['examples/search_shop.mjs', EXAMPLE],
    ['harness/test.ts', HARNESS],
  ]);
  for (const name of BROWSER_FILES) files.set(`harness/browser/${name}`, read(`browser/${name}`));
  return files;
}
