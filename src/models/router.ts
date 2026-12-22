import type { Judge, ModelEndpoint, ModelReply, ModelRequest, ModelRouter, Task, ToolSpec } from '../contracts.ts';
import { anthropicEndpoint } from './anthropic.ts';
import type { ChoiceRequest } from './http.ts';
import { isRecord } from './http.ts';
import { openaiEndpoint } from './openai.ts';

export function createRouter(endpoints: ModelEndpoint[]): ModelRouter {
  const byName = new Map(endpoints.map((endpoint) => [endpoint.name, endpoint]));
  return {
    endpoints: () => endpoints.map((endpoint) => ({ name: endpoint.name, kind: endpoint.kind, contextTokens: endpoint.contextTokens })),
    complete(choice, req) {
      const endpoint = byName.get(choice.endpoint);
      if (!endpoint) {
        const known = endpoints.map((e) => e.name).join(', ') || 'none';
        return Promise.reject(new Error(`Unknown model endpoint "${choice.endpoint}". Configured: ${known}.`));
      }
      return endpoint.complete(choice.model, req);
    },
  };
}

/**
 * One of the router's endpoints as an endpoint of its own. A Model built on it calls through the router,
 * so whatever is wrapped around the router (CATScan's model spans) sees every call the Model makes.
 */
export function endpointOf(router: Pick<ModelRouter, 'complete' | 'endpoints'>, name: string): ModelEndpoint {
  const info = router.endpoints().find((endpoint) => endpoint.name === name);
  if (!info) throw new Error(`Unknown model endpoint "${name}". Configured: ${router.endpoints().map((e) => e.name).join(', ') || 'none'}.`);
  return { ...info, complete: (model, req) => router.complete({ endpoint: name, model }, req) };
}

/** ANTHROPIC_BASE_URL is deliberately not read: on the dev machine it points at an unrelated proxy. */
export function endpointsFromEnv(env: Record<string, string | undefined>): ModelEndpoint[] {
  const endpoints: ModelEndpoint[] = [];
  if (env.ANTHROPIC_API_KEY) {
    endpoints.push(
      anthropicEndpoint({ name: 'anthropic', apiKey: env.ANTHROPIC_API_KEY, baseUrl: env.BROWSY_ANTHROPIC_BASE_URL || undefined }),
    );
  }
  if (env.OPENAI_API_KEY) {
    endpoints.push(openaiEndpoint({ name: 'openai', apiKey: env.OPENAI_API_KEY, baseUrl: env.OPENAI_BASE_URL || undefined }));
  }
  return endpoints;
}

const PICK: ToolSpec = {
  name: 'pick_task',
  description: 'Say which open task the message belongs to, or "none" if it starts a new task.',
  schema: {
    type: 'object',
    properties: {
      taskId: { type: 'string', description: 'The id of the open task, or "none".' },
      confidence: { type: 'number', minimum: 0, maximum: 1, description: 'How sure you are, from 0 to 1.' },
    },
    required: ['taskId', 'confidence'],
  },
};

const NAME: ToolSpec = {
  name: 'name_task',
  description: 'Give the task a short name.',
  schema: {
    type: 'object',
    properties: { title: { type: 'string', description: '2 to 4 plain words, for example "Cheapest flight to Goa".' } },
    required: ['title'],
  },
};

const CHAT: ToolSpec = {
  name: 'reply_or_task',
  description: 'Say whether the message is small talk to answer in chat, or a request that needs work.',
  schema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['chat', 'task'], description: 'chat: a greeting, thanks, how are you, a joke, a question about you. task: anything to look up, find, check, book, or do, or anything about an earlier task.' },
      reply: { type: 'string', description: 'For chat: a short, warm reply of one or two sentences, as a friendly assistant. Empty for task.' },
    },
    required: ['kind', 'reply'],
  },
};

const SPLIT: ToolSpec = {
  name: 'split_tasks',
  description: 'List the separate tasks the message asks for.',
  schema: {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        items: { type: 'string' },
        description: 'One entry per separate task, each worded so it makes sense alone. One entry if the message asks for one thing.',
      },
    },
    required: ['tasks'],
  },
};

const firstWords = (text: string, count: number): string => text.trim().split(/\s+/).slice(0, count).join(' ');

/** The one forced tool call's arguments, or undefined when the model failed or answered some other way. */
async function ask(
  complete: (req: ModelRequest) => Promise<ModelReply>,
  tool: ToolSpec,
  system: string,
  text: string,
  maxTokens = 300,
): Promise<Record<string, unknown> | undefined> {
  const req: ChoiceRequest = { system, messages: [{ role: 'user', text }], tools: [tool], toolChoice: { name: tool.name }, maxTokens };
  try {
    const reply = await complete(req);
    const call = reply.calls.find((c) => c.name === tool.name);
    if (!call) console.error(`The judge's ${tool.name} call answered without calling the tool.`);
    return call && isRecord(call.args) ? call.args : undefined;
  } catch (error) {
    // Said, not hidden: a failing judge is why a task has no title or a message goes to the wrong task.
    console.error(`The judge's ${tool.name} call failed: ${error instanceof Error ? error.message.split('\n')[0]!.slice(0, 300) : String(error)}`);
    return undefined;
  }
}

export function modelJudge(complete: (req: ModelRequest) => Promise<ModelReply>): Judge {
  return {
    async whichTask(text: string, open: Task[]) {
      if (open.length === 0) return { confidence: 0 };
      const list = open
        .map((task) => {
          const asked = task.pendingQuestion ? ` It is waiting for an answer to: "${task.pendingQuestion}".` : '';
          return `- id ${task.id}: "${task.title}". Request: "${task.request.slice(0, 300)}".${asked}`;
        })
        .join('\n');
      const args = await ask(
        complete,
        PICK,
        'You route a person\'s chat message to one of their open browser tasks. Call pick_task once.',
        `Open tasks:\n${list}\n\nNew message: "${text}"\n\nWhich open task is this message about? Use "none" if it is a new request.`,
      );
      if (!args || typeof args.taskId !== 'string' || typeof args.confidence !== 'number' || !Number.isFinite(args.confidence)) {
        return { confidence: 0 };
      }
      const confidence = Math.min(1, Math.max(0, args.confidence));
      if (args.taskId === 'none') return { confidence };
      const match = open.find((task) => task.id === args.taskId);
      return match ? { taskId: match.id, confidence } : { confidence: 0 };
    },

    async splitTasks(text: string) {
      const args = await ask(
        complete,
        SPLIT,
        'A person sent a message to a browser agent. Split it into separate tasks only when it asks for unrelated pieces of work that could be done at the same time by different agents. Steps of one job stay together as one task. Keep the person\'s own details in each task. Call split_tasks once.',
        `Message: "${text}"`,
        1000,
      );
      const tasks = args && Array.isArray(args.tasks) ? args.tasks.filter((t): t is string => typeof t === 'string' && t.trim() !== '').map((t) => t.trim()) : [];
      return tasks.length > 1 && tasks.length <= 8 ? tasks : [text];
    },

    async converse(text: string, about: { name?: string } = {}) {
      const system = [
        'You are Browsy, a friendly assistant in a chat. Browsy can also browse the web and do things on sites for the person.',
        'Decide whether the message is small talk (answer it yourself, briefly) or a request that needs work. When unsure, it is a task.',
        ...(about.name ? [`The person is called ${about.name}.`] : []),
        'Call reply_or_task once.',
      ].join(' ');
      const args = await ask(complete, CHAT, system, `Message: "${text.slice(0, 500)}"`);
      const reply = args && args.kind === 'chat' && typeof args.reply === 'string' ? args.reply.trim() : '';
      return reply || undefined;
    },
    async nameTask(request: string) {
      // No title rather than the request's first words: a title that reads like half a sentence is worse than none.
      const args = await ask(complete, NAME, 'You name browser tasks. Call name_task once.', `Request: "${request.slice(0, 500)}"`);
      return args && typeof args.title === 'string' ? firstWords(args.title.replace(/^["'\s]+|["'.\s]+$/g, ''), 4) : '';
    },
  };
}
