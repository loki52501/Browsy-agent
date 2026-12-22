// What went where in one trace: which span's output came into which span. Worked out from the spans
// themselves, so it needs nothing recorded beyond them:
//   - a model call asked for a tool call (its toolCalls hold the tool span's callId);
//   - a tool's result was read by the next model call of the same agent;
//   - a saved page was read by a script that names it (computer save path, computer run files);
//   - a worker's answer reached the wait of the agent that started it, and the root's answer the chat;
//   - the person's message started the request.
import type { SpanRecord } from './model.ts';

export type LinkWhat = 'asked for' | 'result read by' | 'saved page read by' | 'answer to' | 'answer sent' | 'request';
export interface SpanLink {
  from: string;
  to: string;
  what: LinkWhat;
}

const end = (s: SpanRecord): number => s.startedAt + s.durationMs;
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

export function linksOf(spans: SpanRecord[]): SpanLink[] {
  const links: SpanLink[] = [];
  const sorted = [...spans].sort((a, b) => a.startedAt - b.startedAt);
  const llms = sorted.filter((s) => s.kind === 'llm');
  const tools = sorted.filter((s) => s.kind === 'tool');

  // A model call and the tool calls it asked for, by call id; then each result and the model call that read it.
  const askedBy = new Map<string, SpanRecord>();
  for (const llm of llms) for (const id of strings(llm.attrs.toolCalls)) askedBy.set(`${llm.agent}\u0000${id}`, llm);
  for (const tool of tools) {
    const callId = typeof tool.attrs.callId === 'string' ? tool.attrs.callId : null;
    const asker = callId ? askedBy.get(`${tool.agent}\u0000${callId}`) : undefined;
    if (asker) links.push({ from: asker.spanId, to: tool.spanId, what: 'asked for' });
    const reader = llms.find((l) => l.agent === tool.agent && l.startedAt >= end(tool) && (!asker || l.startedAt > asker.startedAt));
    if (reader) links.push({ from: tool.spanId, to: reader.spanId, what: 'result read by' });
  }

  // A page saved on the computer and the scripts that read it.
  const saves = sorted.filter((s) => s.kind === 'engine' && s.name === 'computer save' && typeof s.attrs.path === 'string');
  for (const run of sorted.filter((s) => s.kind === 'engine' && s.name === 'computer run')) {
    for (const file of strings(run.attrs.files)) {
      const saved = [...saves].reverse().find((s) => s.attrs.path === file && end(s) <= run.startedAt + 1);
      if (saved) links.push({ from: saved.spanId, to: run.spanId, what: 'saved page read by' });
    }
  }

  // A worker's answer reached its parent's next wait on the team; the root's answer went to the chat.
  const tasks = sorted.filter((s) => s.kind === 'task');
  for (const task of tasks) {
    const path = typeof task.attrs.path === 'string' ? task.attrs.path : task.agent;
    const parentPath = path.slice(0, path.lastIndexOf('/'));
    if (!parentPath) continue;
    const wait = tools.find((t) => t.name === 'team' && t.agent === parentPath && end(t) >= end(task) - 1);
    if (wait) links.push({ from: task.spanId, to: wait.spanId, what: 'answer to' });
  }
  const root = sorted.find((s) => s.parentSpanId === null);
  if (root) {
    for (const out of sorted.filter((s) => s.kind === 'channel.out' && s.startedAt >= root.startedAt)) links.push({ from: root.spanId, to: out.spanId, what: 'answer sent' });
    const inbound = sorted.find((s) => s.kind === 'channel.in');
    if (inbound && inbound.spanId !== root.spanId) links.push({ from: inbound.spanId, to: root.spanId, what: 'request' });
  }
  return links;
}
