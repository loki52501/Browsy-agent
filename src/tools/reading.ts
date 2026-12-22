// Reading a file the person sent, as text.
import { LEVELS } from '../contracts.ts';
import type { Tool, ToolResult } from '../contracts.ts';
import { failureOf } from './failure.ts';
import { findFile, readHeld } from './files.ts';
import { mismatch, num, obj, str } from './schema.ts';

/** How many characters one call returns. A longer file is read in parts. */
const PART_CHARS = 20_000;

const INPUTS = obj({ path: str('The file, by the name or path it was received under.'), offset: num('The character to start from. Default 0.') }, ['path']);

export function readingTools(opts: { filesDir: string }): Tool[] {
  const check: Tool['check'] = (args) => {
    const problem = mismatch(INPUTS, args);
    return problem ? { ok: false, message: problem } : { ok: true };
  };
  const readFile: Tool = {
    name: 'read_file',
    description: 'Read a file the person sent, as text. Long files come in parts: pass the offset the previous part ended at. Text, CSV, JSON, Markdown and HTML can be read; a PDF, picture or office document cannot.',
    inputs: INPUTS,
    family: 'reading',
    levels: LEVELS,
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check,
    async run(args, ctx): Promise<ToolResult> {
      const checked = check(args, ctx);
      if (!checked.ok) return { kind: 'error', errorClass: 'bad_args', message: checked.message };
      try {
        const file = await findFile(opts.filesDir, ctx.chatId, String(args.path));
        const bytes = await readHeld(file);
        // A zero byte in the first part means the file is not text.
        if (bytes.subarray(0, 8000).includes(0)) {
          return { kind: 'error', errorClass: 'not_text', message: `"${file.name}" (${file.mime}, ${file.bytes} bytes) is not a text file, so it cannot be read as text.` };
        }
        const text = bytes.toString('utf8');
        const offset = Math.max(0, Math.round(Number(args.offset ?? 0)));
        const part = text.slice(offset, offset + PART_CHARS);
        const end = offset + part.length;
        const more = end < text.length ? `\nMore follows: call read_file with offset ${end}.` : '';
        return {
          kind: 'ok',
          output: `"${file.name}" (${file.mime}), characters ${offset} to ${end} of ${text.length}:\n${part}${more}`,
          data: { name: file.name, mime: file.mime, bytes: file.bytes, offset, end, total: text.length },
        };
      } catch (error) {
        return { kind: 'error', ...failureOf(error) };
      }
    },
  };
  return [readFile];
}
