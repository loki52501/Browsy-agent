// Everything the app knows, derived from the event log by one reducer.
import { ROLES, TERMINAL } from './contracts.ts';
import type { Event, ModelChoice, Role, State, Task, TaskId, TaskStatus } from './contracts.ts';

/** Legal status moves. A move not listed here is ignored, so replaying any log never throws. */
const NEXT: Record<TaskStatus, readonly TaskStatus[]> = {
  queued: ['running', 'done', 'failed', 'stopped'],
  running: ['waiting_user', 'done', 'failed', 'stopped'],
  waiting_user: ['running', 'done', 'failed', 'stopped'],
  done: [],
  failed: [],
  stopped: [],
};

export function isOpen(task: Task): boolean {
  return !TERMINAL.includes(task.status);
}

export function initialState(defaults: Record<Role, ModelChoice>): State {
  return {
    tasks: new Map(),
    models: { lead: { ...defaults.lead }, judge: { ...defaults.judge } },
    sent: new Map(),
    clarify: new Map(),
  };
}

/** Applies one event to `state` in place and returns the same object. */
export function reduce(state: State, event: Event): State {
  switch (event.type) {
    case 'task.created':
      if (!state.tasks.has(event.taskId)) {
        state.tasks.set(event.taskId, {
          id: event.taskId,
          title: event.title,
          request: event.request,
          channel: { ...event.channel },
          status: 'queued',
          model: { ...event.model },
          ...(event.follows ? { follows: event.follows } : {}),
          steps: 0,
          createdAt: event.ts,
          updatedAt: event.ts,
        });
      }
      return state;
    case 'task.thread': {
      const threadId = event.threadId;
      return edit(state, event, (task) => {
        task.channel = { ...task.channel, threadId };
      });
    }
    case 'task.started':
      return move(state, event, 'running');
    case 'task.asked': {
      const question = event.question;
      return move(state, event, 'waiting_user', (task) => {
        task.pendingQuestion = question;
      });
    }
    case 'task.steered':
      // The message moved the task on, but its question is still open.
      return move(state, event, 'waiting_user');
    case 'task.update':
      return state;
    case 'task.message':
      // A message answers a waiting task; to a queued or running task it changes no status.
      return state.tasks.get(event.taskId)?.status === 'waiting_user' ? move(state, event, 'running') : state;
    case 'task.done': {
      const answer = event.answer;
      return move(state, event, 'done', (task) => {
        task.answer = answer;
      });
    }
    case 'task.failed': {
      const error = event.error;
      return move(state, event, 'failed', (task) => {
        task.error = error;
      });
    }
    case 'task.stopped':
      return move(state, event, 'stopped');
    case 'browser.opened': {
      const url = event.liveViewUrl;
      return url === undefined
        ? state
        : edit(state, event, (task) => {
            task.liveViewUrl = url;
          });
    }
    case 'step.action':
    case 'step.tool':
      return edit(state, event, (task) => {
        task.steps += 1;
      });
    case 'channel.sent':
      state.sent.set(`${event.channel.chatId}:${event.messageId}`, event.taskId);
      return state;
    case 'clarify.asked':
      state.clarify.set(event.chatId, { text: event.text, candidates: [...event.candidates] });
      return state;
    case 'clarify.resolved':
      state.clarify.delete(event.chatId);
      return state;
    case 'settings.model':
      state.models[event.role] = { ...event.choice };
      return state;
    case 'task.stop_requested':
    case 'task.queued':
    case 'browser.gone':
    case 'step.model':
    case 'anomaly':
      return state;
  }
}

function edit(state: State, event: { taskId: TaskId; ts: number }, apply: (task: Task) => void): State {
  const task = state.tasks.get(event.taskId);
  if (task) {
    apply(task);
    task.updatedAt = event.ts;
  }
  return state;
}

function move(state: State, event: { taskId: TaskId; ts: number }, to: TaskStatus, apply?: (task: Task) => void): State {
  const task = state.tasks.get(event.taskId);
  if (!task || !NEXT[task.status].includes(to)) return state;
  if (task.status === 'waiting_user') delete task.pendingQuestion;
  task.status = to;
  apply?.(task);
  task.updatedAt = event.ts;
  return state;
}

export type ModelChange = { ok: true; role: Role; choice: ModelChoice } | { ok: false; error: string };

/**
 * The rules for changing a role's model, shared by the /model command and the panel.
 * Without an endpoint the role keeps its current one and only the model changes.
 */
export function modelChange(
  state: State,
  endpoints: readonly string[],
  input: { role: string; endpoint?: string; model: string },
): ModelChange {
  const role = ROLES.find((r) => r === input.role);
  if (!role) return { ok: false, error: `Unknown role "${input.role}". Roles: ${ROLES.join(', ')}.` };
  const model = input.model.trim();
  if (!model) return { ok: false, error: 'Give a model id.' };
  const endpoint = input.endpoint?.trim() || state.models[role].endpoint;
  if (!endpoints.includes(endpoint)) {
    return { ok: false, error: `Unknown endpoint "${endpoint}". Configured: ${endpoints.join(', ') || 'none'}.` };
  }
  return { ok: true, role, choice: { endpoint, model } };
}
