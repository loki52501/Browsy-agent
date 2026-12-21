// A new person is asked what to call them before their first request runs.
// `decideName` is the whole rule and touches nothing; `askName` reads and saves around it.
import type { Inbound } from '../contracts.ts';
import type { UserStore } from '../memory/userMemory.ts';

export type NameState =
  | { kind: 'known' }
  | { kind: 'unasked' }
  /** `held` is the request that arrived before the question; it runs once the question is settled. */
  | { kind: 'asked'; held?: Inbound }
  | { kind: 'declined' };

export type NameDecision = {
  /** Sent to the person, as a reply to their message. */
  reply?: string;
  /** The messages the gateway now handles as it would without the name question, in order. */
  handle: Inbound[];
  then: { kind: 'keep' } | { kind: 'asked'; held?: Inbound } | { kind: 'named'; name: string } | { kind: 'declined' };
};

export const NAME_QUESTION = 'Hi, I am Browsy. Before I start: what should I call you?';

export function decideName(state: NameState, inbound: Inbound): NameDecision {
  if (state.kind === 'known' || state.kind === 'declined') return { handle: [inbound], then: { kind: 'keep' } };
  const text = inbound.text.trim();
  const isCommand = text.startsWith('/');
  if (state.kind === 'unasked') {
    // A command such as /start is answered now; a request waits for the name.
    return isCommand
      ? { reply: NAME_QUESTION, handle: [inbound], then: { kind: 'asked' } }
      : { reply: NAME_QUESTION, handle: [], then: { kind: 'asked', held: inbound } };
  }
  if (isCommand) return { handle: [inbound], then: { kind: 'keep' } };
  const held = state.held ? [state.held] : [];
  const name = inbound.file ? undefined : parseName(text);
  if (name) return { reply: `Nice to meet you, ${name}.`, handle: held, then: { kind: 'named', name } };
  if (REFUSAL.test(text)) return { reply: 'No problem.', handle: held, then: { kind: 'declined' } };
  // Not a name: the person went on with their work, so the question is dropped and nothing is lost.
  return { handle: [...held, inbound], then: { kind: 'declined' } };
}

/** Runs the name question for one message. The gateway sends `reply`, then handles `handle`. */
export async function askName(user: UserStore, inbound: Inbound): Promise<Pick<NameDecision, 'reply' | 'handle'>> {
  const { reply, handle, then } = decideName(await nameState(user), inbound);
  if (then.kind === 'named') await user.setProfile({ name: then.name, callMe: then.name });
  if (then.kind === 'asked') await user.setNameQuestion({ status: 'asked', ...(then.held ? { held: then.held } : {}) });
  if (then.kind === 'declined') await user.setNameQuestion({ status: 'declined' });
  return { ...(reply === undefined ? {} : { reply }), handle };
}

async function nameState(user: UserStore): Promise<NameState> {
  if ((await user.getProfile()).name) return { kind: 'known' };
  const question = await user.nameQuestion();
  if (!question) return { kind: 'unasked' };
  return question.status === 'declined' ? { kind: 'declined' } : { kind: 'asked', ...(question.held ? { held: question.held } : {}) };
}

const REFUSAL = /^(no|nope|no thanks|no thank you|skip|none|later|not now|never mind|nevermind)[.!]*$/i;
const LEAD_IN = /^(?:(?:hi|hello|hey)[,!. ]+)?(?:my name is|my name's|you can call me|just call me|call me|i am|i'm|im|it's|its|it is|this is|name:)\s+/i;
const NAME_WORD = /^[\p{L}\p{M}'’.-]+$/u;
/** A bare answer may be this many words; more than that reads as a request, not a name. */
const BARE_WORDS = 3;
const NAME_CHARS = 40;

/** The name in an answer such as "Loki", "I'm Loki." or "call me Mary Ann"; undefined when it is not a name. */
export function parseName(text: string): string | undefined {
  const answer = text.trim();
  if (REFUSAL.test(answer)) return undefined;
  const lead = LEAD_IN.exec(answer);
  const name = answer.slice(lead?.[0].length ?? 0).replace(/[.!,]+$/, '').trim();
  const words = name.split(/\s+/);
  const fits = name.length > 0 && name.length <= NAME_CHARS && words.length <= (lead ? BARE_WORDS + 1 : BARE_WORDS);
  return fits && words.every((word) => NAME_WORD.test(word)) ? name : undefined;
}
