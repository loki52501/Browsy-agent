// The workspace a tool job hands Claude Code: the brief, the recipe shapes, an example recipe, the
// evidence, and a harness that replays the recipe against the test browser with Browsy's own
// replayer. The source files are ours, sent as they are: Node in the image runs TypeScript without a
// build. Claude Code writes a recipe as data, never code Browsy runs. Nothing in it is secret; the
// sign-in token never enters the bundle.
import { readFileSync } from 'node:fs';

export type ToolJobSpec = {
  id: string;
  /** The host the recipe works on, such as the-internet.herokuapp.com. */
  site: string;
  /** Lower case with underscores. */
  name: string;
  /** What the recipe must do, in plain words. */
  goal: string;
  /** Where the recipe's test starts. */
  startUrl: string;
  /** What went wrong before, when a flag raised the job: the run as text. */
  evidence?: string;
};

const SRC = new URL('../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, SRC), 'utf8');

/** What the harness runs: the replayer, the parser and check, and the CDP session, with every file they import. */
const ENTRIES = ['recipes/replay.ts', 'recipes/parse.ts', 'recipes/check.ts', 'browser/session.ts'];
const IMPORT = /^\s*(?:import|export)\s+(type\s+)?[^'"]*?from\s+'(\.[^']+)'|^\s*import\s+'(\.[^']+)'/gm;

/** Paths under src/ of `entries` and everything they import at run time (type-only imports are erased by Node). */
export function sourceClosure(entries: string[] = ENTRIES): string[] {
  const seen = new Set<string>();
  const walk = (path: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    for (const match of read(path).matchAll(IMPORT)) {
      if (match[1]) continue;
      walk(new URL(match[2] ?? match[3]!, new URL(path, SRC)).pathname.slice(SRC.pathname.length));
    }
  };
  for (const entry of entries) walk(entry);
  return [...seen];
}

/** The lines of contracts.ts from `start` up to the next blank line after it. */
function excerpt(source: string, start: string): string {
  const from = source.indexOf(start);
  if (from < 0) throw new Error(`contracts.ts has no "${start}"`);
  const rest = source.slice(from);
  const end = rest.search(/\n\s*\n/);
  return end < 0 ? rest : rest.slice(0, end);
}

const EXAMPLE = {
  name: 'search_shop',
  scope: { kind: 'site', host: 'shop.example' },
  problem: 'Agents typed into the search box and waited, without submitting.',
  description: 'Searches the shop and opens the results page.',
  inputs: [{ name: 'search', description: 'What to search for', required: true }],
  steps: [
    { kind: 'go_to', url: { text: 'https://shop.example/' } },
    { kind: 'wait_for', target: { role: 'textbox', name: { text: 'Search' } } },
    { kind: 'type', target: { role: 'textbox', name: { text: 'Search' } }, value: { input: 'search' }, submit: true },
    { kind: 'wait_for', text: { text: 'You searched for' } },
  ],
  test: { startUrl: 'https://shop.example/', inputs: { search: 'red shoes' }, success: 'You searched for: red shoes' },
};

const HARNESS = `// Replays out/recipe.json against the test browser the way Browsy's own test will: parse it, run
// the safety check, open the test's start address, replay with the test's inputs, and look for the
// success text. It uses Browsy's own replayer, copied under harness/src.
//   node harness/test.ts
import { readFileSync } from 'node:fs';
import { cdpSession } from './src/browser/session.ts';
import { safetyCheck } from './src/recipes/check.ts';
import { parseRecipeDraft } from './src/recipes/parse.ts';
import { createReplayer } from './src/recipes/replay.ts';

const parsed = parseRecipeDraft(JSON.parse(readFileSync(new URL('../out/recipe.json', import.meta.url), 'utf8')));
if (!parsed.ok) throw new Error('out/recipe.json: ' + parsed.message);
const recipe = { ...parsed.value, id: parsed.value.name + '@test', version: 0, score: { uses: 0, passed: 0 }, createdAt: 0 };
const safe = safetyCheck(recipe);
if (!safe.ok) throw new Error(safe.message);
const cdpUrl = process.env.TEST_CDP_URL;
if (!cdpUrl) throw new Error('TEST_CDP_URL is not set');
const browser = await cdpSession({ cdpUrl });
try {
  const opened = await browser.act({ tool: 'navigate', url: recipe.test.startUrl });
  if (!opened.ok) throw new Error('could not open ' + recipe.test.startUrl + ': ' + opened.message);
  const ctx = { session: 'harness', path: '/harness', level: 'worker', signal: new AbortController().signal, browser };
  const result = await createReplayer().replay(recipe, recipe.test.inputs, ctx);
  const page = await browser.observe();
  const passed = result.kind === 'ok';
  console.log(JSON.stringify({ passed, result: result.kind, ...(result.kind === 'error' ? { stop: result.message.split('\\n')[0] } : {}), url: page.url, title: page.title, success: recipe.test.success }));
  process.exitCode = passed ? 0 : 1;
} finally {
  await browser.close();
}
`;

function brief(job: ToolJobSpec, contracts: string): string {
  return `# Recipe job ${job.id}

Write one recipe for Browsy, a browser agent. A recipe is a saved way through one job on one site, written as data: a list of steps that Browsy's own replayer carries out in a browser. You write no code that Browsy runs.

## The recipe

- Site: ${job.site}
- Name: ${job.name}
- What it must do: ${job.goal}
- Its test starts at: ${job.startUrl}

## What you write

1. \`out/recipe.json\`: one recipe in the shape below, without id, version, score, createdAt, status, on or from. See \`examples/search_shop.json\`.
   - Name every target by its role and name as the page reports them (\`button "Search"\`), never by position.
   - A value is \`{"text": ...}\` written in the recipe, or \`{"input": ...}\` naming one of its inputs.
   - After each step that should change the page, add a \`wait_for\` on what should then be there, so a step that did nothing stops the replay.
   - \`scope\` is \`{"kind": "site", "host": "${job.site}"}\`. Every written address stays on ${job.site}.
   - No run_script or save_file steps. Do not pay, type passwords, send messages or delete anything: Browsy refuses such a recipe.
   - \`test.success\` is text the final page shows when the recipe worked.
2. \`out/summary.md\`: a few lines on what the recipe does and how you tested it.

You may write scripts of your own under \`scratch/\` to look at the page while you work; they are not sent back.

## How to test

Run \`node harness/test.ts\`. It connects to a real browser, opens the test's start address, replays your recipe with Browsy's replayer, and prints \`passed: true\` when every step fit and the success text is on the final page. When a step does not fit, it says which. Browsy replays it three times in fresh browsers before any agent may use it. Finish when it passes.

## How to look at the page

\`harness/src/browser/session.ts\` exports \`cdpSession({ cdpUrl: process.env.TEST_CDP_URL })\`, whose \`observe()\` gives the url, title, text and elements (ref, role, name) the replayer matches against.

## The shapes

\`\`\`ts
${contracts}
\`\`\`
${job.evidence ? `\n## What went wrong before\n\n${job.evidence}\n` : ''}`;
}

/** Path inside the job folder to file text. */
export function buildBundle(job: ToolJobSpec): Map<string, string> {
  const contracts = read('contracts.ts');
  const shapes = ['export type PageElement', 'export type StepValue', 'export type StepTarget', 'export type Step =', 'export type RecipeInput', 'export type RecipeTestSpec'].map((start) => excerpt(contracts, start)).join('\n\n');
  const files = new Map<string, string>([
    ['BRIEF.md', brief(job, shapes)],
    ['examples/search_shop.json', JSON.stringify(EXAMPLE, null, 2)],
    ['harness/test.ts', HARNESS],
  ]);
  for (const path of sourceClosure()) files.set(`harness/src/${path}`, read(path));
  return files;
}
