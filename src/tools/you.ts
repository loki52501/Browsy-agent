// The tools that reach the person: a question, and handing the page over. Both stop and wait;
// neither does anything to the page.
import { LEVELS } from '../contracts.ts';
import type { Tool, ToolResult } from '../contracts.ts';
import { forgetPage } from './browser.ts';
import { actionIdOf } from './gate.ts';
import { mismatch, obj, str } from './schema.ts';
import type { Schema } from './schema.ts';

function youTool(name: string, description: string, inputs: Schema, ask: (args: Record<string, unknown>) => string, answered: Tool['run']): Tool {
  const check: Tool['check'] = (args) => {
    const problem = mismatch(inputs, args);
    return problem ? { ok: false, message: problem } : { ok: true };
  };
  return {
    name,
    description,
    inputs,
    family: 'you',
    levels: LEVELS,
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check,
    async run(args, ctx): Promise<ToolResult> {
      const checked = check(args, ctx);
      if (!checked.ok) return { kind: 'error', errorClass: 'bad_args', message: checked.message };
      const actionId = actionIdOf(name, args);
      if (ctx.approved === actionId) return answered(args, ctx);
      return { kind: 'needs_you', reason: 'question', question: ask(args), actionId };
    },
  };
}

export function youTools(): Tool[] {
  return [
    youTool(
      'ask_user',
      'Ask the person a question and wait for the answer. Use it when only they can decide or provide something.',
      obj({ question: str('One short, plain question.') }, ['question']),
      (args) => String(args.question),
      async () => ({ kind: 'ok', output: 'The person said yes.' }),
    ),
    youTool(
      'hand_over',
      'Hand the page to the person and wait until they hand it back: for a password, a payment, a CAPTCHA, or anything only they should do. Say what you need them to do.',
      obj({ why: str('What the person should do on the page, in one short sentence.') }, ['why']),
      (args) => `Please take over the page: ${String(args.why)} Tell me when you are done.`,
      async (_args, ctx) => {
        if (ctx.browser) forgetPage(ctx.browser);
        return { kind: 'ok', output: 'The person has handed the page back. Read the page before acting: it may have changed.' };
      },
    ),
  ];
}
