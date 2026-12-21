// Real calls to System One with made-up messages: does the new-versus-continue truth table hold, and how fast is it?
process.loadEnvFile('.env');
import type { Task, TaskId } from '../../src/contracts.ts';
import { decide, questionsFor } from '../../src/judge/systemone.ts';

const task = (title: string, request: string, pendingQuestion?: string): Task => ({
  id: title as TaskId, title, request, channel: { kind: 'telegram', chatId: 1 }, status: pendingQuestion ? 'waiting_user' : 'running',
  model: { endpoint: 'e', model: 'm' }, steps: 3, createdAt: 0, updatedAt: 0, ...(pendingQuestion ? { pendingQuestion } : {}),
});
const open = [
  task('Table at Lucas', 'book a table for two at Lucas on Friday at 8pm', 'They only have 7pm or 9:30pm. Which one?'),
  task('Laptop order', 'find the cheapest 16 inch MacBook Pro and add it to my cart'),
];
const cases: [string, string][] = [
  ['9:30 is fine', 'Table at Lucas'],
  ['actually make it three people', 'Table at Lucas'],
  ['get the one with 32gb ram', 'Laptop order'],
  ['how is it going with the macbook?', 'Laptop order'],
  ['find me a flight to Goa next weekend', 'NEW'],
  ['what is the weather in Delhi tomorrow', 'NEW'],
  ['make it cheaper', 'ASK'],
  ['yes', 'Table at Lucas'],
  ['cancel that', 'ASK'],
  ['book the table and also check train tickets to Pune', 'ASK'],
];
const model = process.argv[2] ?? 'jev-1.16.0';
let right = 0;
for (const [message, want] of cases) {
  const body = {
    model,
    state: { message, running_tasks: open.map((t) => ({ name: t.title, asked_for: t.request, status: t.status })) },
    questions: {
      ...questionsFor(open),
      several: { type: 'noul', instructions: 'Does `message` ask for more than one separate piece of work?', criteria: { true: 'The message asks for two or more unrelated things to be done.', false: 'The message asks for one thing, or only answers or comments.' } },
    },
  };
  const started = Date.now();
  const res = await fetch('https://api.typesafe.ai/v1/systemone', { method: 'POST', headers: { authorization: `Bearer ${process.env.JEV_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const ms = Date.now() - started;
  const json = (await res.json()) as any;
  if (!res.ok) { console.log(res.status, JSON.stringify(json).slice(0, 300)); break; }
  const nouls: Record<string, number> = {};
  for (const [k, v] of Object.entries<any>(json.answers)) nouls[k] = Math.round(v.noul * 100) / 100;
  const verdict = decide(open, nouls);
  const got = verdict.taskId ?? (verdict.confidence > 0 ? 'NEW' : 'ASK');
  if (got === want) right += 1;
  console.log(`${got === want ? 'ok  ' : 'DIFF'} ${ms}ms "${message}" -> ${got} (want ${want}) ${JSON.stringify(nouls)} tokens=${json.usage?.input_tokens} model=${json.model}`);
}
console.log(`${right}/${cases.length} match my expectation`);
