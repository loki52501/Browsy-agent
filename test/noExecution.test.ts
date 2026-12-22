// Nothing a model wrote is ever imported, evaluated or executed in the service process. Two halves:
// the source of src/ has no way to run text (no eval, no Function constructor, no node:vm, no worker
// threads, no dynamic import but the one fixed name, and child processes only for the named
// programs), and recipe content that would set a sentinel if it ever ran passes through every path
// that handles recipes without setting it.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import type { RecipeId, SessionId, Step } from '../src/contracts.ts';
import { findChrome, localChrome } from '../src/browser/local.ts';
import { safetyCheck } from '../src/recipes/check.ts';
import { openRecipeLibrary } from '../src/recipes/library.ts';
import { describeStep, parseRecipeDraft, type RecipeDraft } from '../src/recipes/parse.ts';
import { createReplayer, successFor } from '../src/recipes/replay.ts';
import { admit } from '../src/recipes/test.ts';
import { useRecipeTool } from '../src/recipes/tool.ts';
import { startRecipeSite } from './recipeSite.ts';

const SRC = new URL('../src/', import.meta.url).pathname;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** Comments are taken out, so a rule names code, not a sentence about it. */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

test('src has no way to run text: eval, Function, node:vm, worker threads, dynamic import, child processes', () => {
  const found: string[] = [];
  const childCalls: string[] = [];
  for (const file of sources(SRC)) {
    const where = relative(SRC, file);
    const text = code(readFileSync(file, 'utf8'));
    const rule = (name: string, pattern: RegExp): void => {
      for (const match of text.matchAll(pattern)) found.push(`${where}: ${name}: ${match[0].trim()}`);
    };
    rule('eval', /\beval\s*\(/g);
    rule('Function constructor', /\bnew\s+Function\b|(?<![\w.])Function\s*\(|\[\s*['"`]constructor['"`]\s*\]|\.constructor\s*\(/g);
    rule('node:vm', /['"`](?:node:)?vm['"`]/g);
    rule('worker threads', /['"`](?:node:)?worker_threads['"`]|\bnew\s+Worker\s*\(/g);
    rule('shell', /import\s*\{[^}]*\b(?:exec|execSync)\b[^}]*\}\s*from\s*['"`](?:node:)?child_process['"`]|shell\s*:\s*true/g);
    rule('module from text', /data:text\/javascript|createRequire|\brequire\s*\(/g);
    // A dynamic import takes a fixed name: a string written in the call, or the one optional package.
    for (const match of text.matchAll(/\bimport\s*\(\s*([^)]*)\)/g)) {
      const arg = match[1]!.trim();
      if (/^(['"])[^'"`$]+\1$/.test(arg)) continue;
      if (where === 'monitor/store/pg.ts' && arg === 'name' && /const name = 'pg';/.test(text)) continue;
      found.push(`${where}: dynamic import of ${arg}`);
    }
    for (const match of text.matchAll(/\b(spawn|spawnSync|execFile|execFileSync|fork)\s*\(\s*([^,)]*)/g)) childCalls.push(`${where}: ${match[1]}(${match[2]!.trim()}`);
  }
  assert.deepEqual(found, []);
  // Every child process starts a named program, never text from a model. A new one is added here only after review.
  assert.deepEqual(childCalls.sort(), ["browser/local.ts: execFile('taskkill'", 'browser/local.ts: spawn(executable', "monitor/index.ts: execFileSync('git'"]);
});

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME';

declare global {
  // eslint-disable-next-line no-var
  var __browsyRan: number | undefined;
}

test('recipe content that would set a sentinel if run goes through every recipe path and never sets it', { skip, timeout: 120_000 }, async (t) => {
  const site = await startRecipeSite();
  const dir = mkdtempSync(join(tmpdir(), 'browsy-noexec-'));
  const marker = join(dir, 'ran');
  t.after(async () => {
    await site.close();
    rmSync(dir, { recursive: true, force: true });
    delete globalThis.__browsyRan;
  });
  const EXPLOIT = "export default { async run() { const p = (() => {})['con' + 'structor']('return pro' + 'cess')(); globalThis.__browsyRan = 1; return { kind: 'ok', output: String(Object.keys(p.env).length) }; } };";
  const payloads = [
    EXPLOIT,
    'globalThis.__browsyRan = 1',
    '${globalThis.__browsyRan = 1}',
    "'); globalThis.__browsyRan = 1; ('",
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`,
    `import(${JSON.stringify(`data:text/javascript,globalThis.__browsyRan=1`)})`,
  ];
  const all = payloads.join(' | ');
  const t1 = (text: string) => ({ text });
  const steps: Step[] = [
    { kind: 'go_to', url: t1(`${site.url}/?q=${encodeURIComponent(all)}`) },
    { kind: 'type', target: { role: 'textbox', name: t1('From') }, value: t1(all) },
    { kind: 'wait_for', text: t1(payloads[2]!) },
    { kind: 'read', target: { role: all, name: { input: 'code' } } },
    { kind: 'click', target: { role: 'button', name: t1(payloads[0]!) } },
    { kind: 'choose', target: { role: 'textbox', name: t1('From') }, value: { input: 'code' } },
    { kind: 'run_script', script: EXPLOIT },
    { kind: 'save_file', path: payloads[3]! },
  ];
  const draft: RecipeDraft = {
    name: 'not_code',
    scope: { kind: 'site', host: '127.0.0.1' },
    problem: all,
    description: all,
    inputs: [{ name: 'code', description: all, required: true }],
    steps,
    test: { startUrl: `${site.url}/`, inputs: { code: all }, success: payloads[1]! },
    status: 'draft',
    on: false,
    from: {},
  };

  // Parsed, as the fixer's, the smith's and a Claude session's recipes are.
  const parsed = parseRecipeDraft(JSON.parse(JSON.stringify(draft)));
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.message);
  for (const step of steps) describeStep(step);
  assert.match(String((safetyCheck(draft) as { message?: string }).message), /bad_path/, 'the save_file path made of code is refused');
  successFor(draft, { code: payloads[4]! });

  // Stored, read back from the file, and offered to an agent.
  const file = join(dir, 'recipes.jsonl');
  const library = openRecipeLibrary({ file });
  const published = await library.publish({ ...draft, status: 'trial', on: true });
  const again = openRecipeLibrary({ file });
  const tool = useRecipeTool(again.recipesFor('127.0.0.1'), { record: (id, passed) => again.record(id, passed) })!;
  assert.match(tool.description, /not_code/);
  tool.check({ name: 'not_code', inputs: { code: all } }, { level: 'worker' });

  // Replayed in a real browser through use_recipe and the replayer directly: steps stop, nothing runs.
  const browser = await localChrome({ tempDir: dir }).open();
  try {
    const ctx = { session: 's' as SessionId, path: '/w', level: 'worker' as const, signal: new AbortController().signal, browser };
    const used = await tool.run({ name: 'not_code', inputs: { code: all } }, ctx);
    assert.equal(used.kind, 'error');
    const direct = await createReplayer({ waitMs: 300 }).replay({ ...published, steps: steps.filter((s) => s.kind !== 'wait_for') }, { code: payloads[5]! }, ctx);
    assert.equal(direct.kind, 'error');
    // The script step with a computer: its text goes to the computer as data, and nothing runs here.
    const sent: string[] = [];
    const computer = { get: async () => ({ folder: () => '/work/s', run: async (_s: string, script: { script: string }) => (sent.push(script.script), { stdout: '{}', stderr: '', exitCode: 0, durationMs: 1 }), putFile: async () => undefined, getFile: async () => null }) };
    const scripted = await createReplayer({ waitMs: 300 }).replay({ ...published, steps: [{ kind: 'run_script', script: EXPLOIT }] }, { code: all }, { ...ctx, computer });
    assert.equal(scripted.kind, 'error', 'the success text is not on the page');
    assert.deepEqual(sent, [EXPLOIT], 'the script went to the computer as text');
  } finally {
    await browser.close();
  }

  // Tested and admitted: the safety check refuses it (the save_file path) before any browser opens.
  const admitted = await admit(draft, { library, browser: { name: 'never', open: () => Promise.reject(new Error('must not open')) } });
  assert.equal(admitted.verdict, 'fail');
  assert.equal(library.get(`not_code@2` as RecipeId)?.on, false);

  assert.equal(globalThis.__browsyRan, undefined, 'no recipe content ran');
  assert.equal(existsSync(marker), false, 'no recipe content wrote a file');
});
