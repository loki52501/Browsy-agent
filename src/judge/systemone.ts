import type { Judge, Task, TaskId } from '../contracts.ts';
import { CONFIDENT } from '../resolver.ts';

// Every question System One is asked lives in this file, so the wording can be read and edited in one place.
// System One gives the judgments; the truth table in `decide` makes the decision.

type Noul = { type: 'noul'; instructions: string; criteria: { true: string; false: string } };

const SETTLED_NO = 0.3;

const describe = (task: Task): string => {
  const asked = task.pendingQuestion ? ` The assistant is waiting for an answer to: "${task.pendingQuestion}"` : '';
  return `"${task.title}", which the user asked for as: "${task.request}".${asked}`;
};

export function questionsFor(open: Task[]): Record<string, Noul> {
  const questions: Record<string, Noul> = {
    starts_new: {
      type: 'noul',
      instructions: 'Does `message` ask for a piece of work that none of the tasks in `running_tasks` covers?',
      criteria: {
        true: 'The message asks for something to be done that is separate from every running task.',
        false: 'The message changes, answers, or asks about a task that is already running.',
      },
    },
  };
  open.forEach((task, index) => {
    questions[`task_${index}`] = {
      type: 'noul',
      instructions: `Is \`message\` about the running task ${describe(task)}`,
      criteria: {
        true: 'The message changes that task, answers its question, or asks how it is going.',
        false: 'The message is about a different task or a different subject.',
      },
    };
  });
  return questions;
}

/**
 * The truth table.
 *   one task says yes, "new" does not say yes   -> that task
 *   "new" says yes, every task says no          -> new task
 *   anything else (two tasks, both, neither)    -> not settled: confidence 0, so the person is asked
 */
export function decide(open: Task[], nouls: Record<string, number>): { taskId?: TaskId; confidence: number } {
  const startsNew = nouls.starts_new ?? 0.5;
  const scored = open.map((task, index) => ({ task, noul: nouls[`task_${index}`] ?? 0.5 }));
  const yes = scored.filter((entry) => entry.noul >= CONFIDENT);
  const only = yes[0];
  if (yes.length === 1 && only && startsNew < CONFIDENT) return { taskId: only.task.id, confidence: only.noul };
  if (startsNew >= CONFIDENT && scored.every((entry) => entry.noul <= SETTLED_NO)) return { confidence: startsNew };
  return { confidence: 0 };
}

export type SystemOneCall = { request: unknown; nouls: Record<string, number>; ms: number };

export function systemOneJudge(opts: {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  /** Receives the exact payload and the answers, for the event log. */
  onCall?: (call: SystemOneCall) => void;
}): Pick<Judge, 'whichTask'> {
  const url = (opts.baseUrl ?? 'https://api.typesafe.ai').replace(/\/$/, '') + '/v1/systemone';
  return {
    async whichTask(text, open) {
      const request = {
        model: opts.model ?? 'jev-1.16.0',
        state: {
          message: text,
          running_tasks: open.map((task) => ({ name: task.title, asked_for: task.request, status: task.status })),
        },
        questions: questionsFor(open),
      };
      const started = Date.now();
      const response = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        throw new Error(`System One answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
      }
      const body = (await response.json()) as { answers?: Record<string, { noul?: unknown }> };
      const nouls: Record<string, number> = {};
      for (const [name, answer] of Object.entries(body.answers ?? {})) {
        if (typeof answer?.noul === 'number') nouls[name] = answer.noul;
      }
      const missing = Object.keys(request.questions).filter((name) => !(name in nouls));
      if (missing.length > 0) throw new Error(`System One left questions unanswered: ${missing.join(', ')}`);
      opts.onCall?.({ request, nouls, ms: Date.now() - started });
      return decide(open, nouls);
    },
  };
}
