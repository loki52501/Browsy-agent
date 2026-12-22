// The orchestrator's progress notes to the person while a task runs. A note is sent at once and the work
// goes on; it asks nothing. Notes closer together than a minimum gap are not sent, so the chat stays readable.
import type { Tool } from '../contracts.ts';

const GAP_MS = 30_000;
const MAX_CHARS = 600;

export function progressTool(opts: { send: (text: string) => void; now?: () => number }): Tool {
  const now = opts.now ?? Date.now;
  let last = -Infinity;
  return {
    name: 'update_user',
    description:
      'Send the person a short progress note while you work, without waiting for an answer: what you have started, what a worker found, or what you are waiting on. One or two plain sentences. It is not for questions (use ask_user) or for the answer.',
    inputs: { type: 'object', properties: { text: { type: 'string', description: 'The note, one or two sentences.' } }, required: ['text'] },
    family: 'you',
    levels: ['orchestrator'],
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check(args) {
      return typeof args.text === 'string' && args.text.trim() ? { ok: true } : { ok: false, message: 'Give the note as text.' };
    },
    async run(args) {
      const at = now();
      if (at - last < GAP_MS) return { kind: 'ok', output: 'Not sent: the last note went out less than 30 seconds ago. Go on working.' };
      last = at;
      opts.send(String(args.text).trim().slice(0, MAX_CHARS));
      return { kind: 'ok', output: 'Sent. Go on working.' };
    },
  };
}
