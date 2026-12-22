// The worker's computer tools. save_page writes the page as it stands to a file on the request
// owner's computer; save_responses writes there the JSON the page itself fetched from its own site;
// run_script runs a script there and gives back its short JSON output. The model reads that output,
// never the file. A script runs only on the computer (a smol machine with no keys and no network),
// never in the service, and may be as long as it needs. When the computer cannot be had now, each
// says so and the worker reads the page the ordinary way.
import type { ComputerScript, Tool, ToolContext, ToolResult } from '../contracts.ts';
import type { PageResult, SavedResponse } from '../browser/page.ts';
import { scrubString } from '../monitor/scrub.ts';
import { NOOP_TELEMETRY, type Telemetry } from '../monitor/Telemetry.ts';
import { mismatch, num, obj, str } from './schema.ts';

/** The most of a page saved: Cleartrip's 231 flights came to 1.35 MB. */
const PAGE_BYTES = 8 * 1024 * 1024;
/** The most output a script may give back: short enough for the model to read whole. */
const OUTPUT_BYTES = 8 * 1024;
const DEFAULT_TIMEOUT_S = 60;
const SHOWN = 200;

const SAVE_INPUTS = obj(
  {
    name: str('A short name for the file, such as "results". It is saved as pages/<name>.html in your folder.'),
    scroll: str('"end" (default) scrolls to the end first, so a list that grows as you scroll is saved whole; "none" saves only what is built now.'),
  },
  ['name'],
);
const RUN_INPUTS = obj(
  {
    language: str('python (with BeautifulSoup and lxml), node or sh.'),
    script: str('The script. It runs in your folder, where pages/<name>.html are. It must print one JSON value, at most 8 KB.'),
    timeout_seconds: num('Seconds before a script that is still running is stopped. Default 60.'),
  },
  ['language', 'script'],
);
const RESPONSES_INPUTS = obj(
  { match: str('Part of the addresses to save, such as "/napi/" or "/api/showtimes". Only responses from the page\'s own site are saved.') },
  ['match'],
);
const LANGUAGES = ['python', 'node', 'sh'] as const;

/** The span's place: the smol machine, and its owner's key. */
const whereOf = (machine: { id: string; owner: string } | undefined) => (machine ? { where: `smol:${machine.id}`, machine: machine.id, owner: machine.owner } : {});
/** The saved pages a script names, so CATScan can link it to the save_page that made each. */
const filesNamed = (script: string): string[] => [...new Set([...script.matchAll(/pages\/[A-Za-z0-9_-]+\.html/g)].map((m) => m[0]))];
const fileName = (name: string): string => name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'page';
/** An address's path, never its query: the query may carry a session or a key. */
const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split(/[?#]/)[0]!;
  }
};
const unavailable = (error: unknown): ToolResult => ({
  kind: 'error',
  errorClass: 'no_computer',
  message: `Your computer cannot be used now: ${error instanceof Error ? error.message : String(error)} Read the page the ordinary way instead.`,
});

export function computerTools(opts: { telemetry?: Telemetry } = {}): Tool[] {
  const telemetry = opts.telemetry ?? NOOP_TELEMETRY;
  const checkWith = (inputs: Record<string, unknown>): Tool['check'] => (args) => {
    const problem = mismatch(inputs, args);
    return problem ? { ok: false, message: problem } : { ok: true };
  };
  const computerOf = async (ctx: ToolContext) => {
    if (!ctx.computer) throw new Error('this Browsy has no computer for agents.');
    return ctx.computer.get();
  };

  const savePage: Tool = {
    name: 'save_page',
    description:
      'Save the page as it stands now to a file on your computer, to read with run_script. Use it for a long list such as search results or a table: one save and one short script give you the rows, instead of scrolling, filtering and reading the page. Every button, link and field in the file carries its ref in a data-browsy-ref attribute, which click takes. Password fields are saved blank.',
    inputs: SAVE_INPUTS,
    family: 'browser',
    levels: ['worker'],
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check: checkWith(SAVE_INPUTS),
    async run(args, ctx): Promise<ToolResult> {
      const problem = mismatch(SAVE_INPUTS, args);
      if (problem) return { kind: 'error', errorClass: 'bad_args', message: problem };
      if (!ctx.browser) return { kind: 'error', errorClass: 'no_browser', message: 'save_page needs a browser.' };
      let computer;
      try {
        computer = await computerOf(ctx);
      } catch (error) {
        return unavailable(error);
      }
      const read = (await ctx.browser.act({ tool: 'html', scrollToEnd: args.scroll !== 'none' } as never)) as PageResult<{ html: string; url: string; title: string; scrolls: number }>;
      if (!read.ok) return { kind: 'error', errorClass: read.errorClass, message: read.message };
      if (!read.data) return { kind: 'error', errorClass: 'unsupported', message: 'This browser cannot give its page as HTML.' };
      const { html, url, title, scrolls } = read.data;
      const bytes = Buffer.byteLength(html);
      if (bytes > PAGE_BYTES) return { kind: 'error', errorClass: 'too_big', message: `The page is ${Math.round(bytes / 1048576)} MB, more than the 8 MB a saved page may be. Read it the ordinary way.` };
      const path = `pages/${fileName(String(args.name))}.html`;
      try {
        await telemetry.span({ kind: 'engine', name: 'computer save', attrs: { path, bytes, url, ...whereOf(computer.machine) } }, () => computer.putFile(`${computer.folder(ctx.session)}/${path}`, html));
      } catch (error) {
        return unavailable(error);
      }
      const data = { path, url, title, bytes, scrolls };
      return { kind: 'ok', output: `save_page: saved as ${path} (${Math.round(bytes / 1024)} KB${scrolls > 0 ? `, after scrolling ${scrolls} times to the end` : ''}). Read it with run_script.\n${JSON.stringify(data)}`, data };
    },
  };

  const saveResponses: Tool = {
    name: 'save_responses',
    description:
      'Save the data the page already loaded from its own site (the JSON of its API calls) to files on your computer, to read with run_script. Give part of the addresses, such as "/api/". Each is saved as responses/<n>-<path>.json in your folder. Nothing is saved while the page has a filled password field, and a response that looks like it holds a key or token is left out.',
    inputs: RESPONSES_INPUTS,
    family: 'browser',
    levels: ['worker'],
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check: checkWith(RESPONSES_INPUTS),
    async run(args, ctx): Promise<ToolResult> {
      const problem = mismatch(RESPONSES_INPUTS, args);
      if (problem) return { kind: 'error', errorClass: 'bad_args', message: problem };
      if (!ctx.browser) return { kind: 'error', errorClass: 'no_browser', message: 'save_responses needs a browser.' };
      let computer;
      try {
        computer = await computerOf(ctx);
      } catch (error) {
        return unavailable(error);
      }
      const read = (await ctx.browser.act({ tool: 'responses', match: String(args.match) } as never)) as PageResult<{ responses: SavedResponse[] }>;
      if (!read.ok) return { kind: 'error', errorClass: read.errorClass, message: read.message };
      if (!read.data) return { kind: 'error', errorClass: 'unsupported', message: 'This browser cannot give the responses its page received.' };
      const files: Array<{ name: string; url_path: string; status: number; bytes: number }> = [];
      const left: string[] = [];
      for (const response of read.data.responses) {
        const urlPath = pathOf(response.url);
        if (scrubString(response.body) !== response.body) {
          left.push(urlPath);
          continue;
        }
        const name = `responses/${files.length + 1}-${fileName(urlPath)}.json`;
        try {
          await telemetry.span({ kind: 'engine', name: 'computer save', attrs: { path: name, bytes: response.bytes, url: urlPath, ...whereOf(computer.machine) } }, () =>
            computer.putFile(`${computer.folder(ctx.session)}/${name}`, response.body),
          );
        } catch (error) {
          return unavailable(error);
        }
        files.push({ name, url_path: urlPath, status: response.status, bytes: response.bytes });
      }
      const data = { files, ...(left.length ? { left_out: left } : {}) };
      const note = left.length ? ` ${left.length} left out because they look like they hold a key or token.` : '';
      if (!files.length) return { kind: 'ok', output: `save_responses: no response of this site with "${String(args.match)}" in its address was saved.${note} Read the page the ordinary way, or try another part of the address.\n${JSON.stringify(data)}`, data };
      return { kind: 'ok', output: `save_responses: saved ${files.length} responses.${note} Read them with run_script.\n${JSON.stringify(data)}`, data };
    },
  };

  const runScript: Tool = {
    name: 'run_script',
    description:
      'Run a script on your computer, in your folder, where the pages and responses you saved are. It must print one JSON value of at most 8 KB: give back the rows or facts you need, never the whole page. Python has BeautifulSoup and lxml. The computer has no internet.',
    inputs: RUN_INPUTS,
    family: 'code',
    levels: ['worker'],
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check: checkWith(RUN_INPUTS),
    async run(args, ctx): Promise<ToolResult> {
      const problem = mismatch(RUN_INPUTS, args);
      if (problem) return { kind: 'error', errorClass: 'bad_args', message: problem };
      const language = String(args.language) as ComputerScript['language'];
      if (!LANGUAGES.includes(language)) return { kind: 'error', errorClass: 'bad_args', message: 'language must be python, node or sh.' };
      const script = String(args.script);
      const timeoutSeconds = Math.max(1, Math.round(Number(args.timeout_seconds ?? DEFAULT_TIMEOUT_S)));
      let computer;
      try {
        computer = await computerOf(ctx);
      } catch (error) {
        return unavailable(error);
      }
      // A span per command: the first 200 characters on the span, the whole script in its payload.
      type Ran = { stdout: string; stderr: string; exitCode: number; durationMs: number };
      const ran: Ran | { failed: unknown } = await telemetry
        .span<Ran>({ kind: 'engine', name: 'computer run', attrs: { language, command: script.slice(0, SHOWN), timeoutSeconds, files: filesNamed(script), ...whereOf(computer.machine) } }, async (span) => {
          const result = await computer.run(ctx.session, { language, script, timeoutSeconds });
          span.set({ exitCode: result.exitCode, ms: result.durationMs, outputBytes: Buffer.byteLength(result.stdout) });
          span.payload({ input: { language, script }, output: { exitCode: result.exitCode, stdout: result.stdout.slice(0, OUTPUT_BYTES), stderr: result.stderr.slice(-2000) } });
          if (result.exitCode !== 0) span.status('error', `exit ${result.exitCode}`);
          return result;
        })
        .catch((error: unknown) => ({ failed: error }));
      if ('failed' in ran) return unavailable(ran.failed);
      const tail = (text: string): string => text.trim().slice(-500);
      if (ran.exitCode === 124) return { kind: 'error', errorClass: 'script_hung', message: `The script was still running after ${timeoutSeconds} s and was stopped. ${tail(ran.stderr)}`.trim() };
      if (ran.exitCode !== 0) return { kind: 'error', errorClass: 'script_failed', message: `The script failed with exit ${ran.exitCode}: ${tail(ran.stderr) || tail(ran.stdout) || 'no output'}` };
      const out = ran.stdout.trim();
      if (Buffer.byteLength(out) > OUTPUT_BYTES) return { kind: 'error', errorClass: 'too_long', message: `The script printed ${Math.round(Buffer.byteLength(out) / 1024)} KB; give back at most 8 KB: only the rows or facts you need.` };
      let value: unknown;
      try {
        value = JSON.parse(out);
      } catch {
        return { kind: 'error', errorClass: 'not_json', message: `The script must print one JSON value. It printed: ${out.slice(0, 500) || '(nothing)'}` };
      }
      return { kind: 'ok', output: `run_script: exit 0 in ${(ran.durationMs / 1000).toFixed(1)} s.\n${JSON.stringify(value)}`, data: value };
    },
  };

  return [savePage, runScript, saveResponses];
}
