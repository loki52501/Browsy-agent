// Which task does an incoming message belong to.
import { bareYesNo } from './replies.ts';
import { isOpen } from './state.ts';
import type { Inbound, Judge, Resolution, State, Task, TaskId } from './contracts.ts';

export const CONFIDENT = 0.8;

/** The task a message points at by its thread or by the message it replies to, finished or not. */
export function direct(inbound: Inbound, state: State): TaskId | undefined {
  const { chatId, threadId } = inbound.channel;
  if (threadId !== undefined) {
    for (const task of state.tasks.values()) {
      if (task.channel.chatId === chatId && task.channel.threadId === threadId) return task.id;
    }
  }
  if (inbound.replyToMessageId !== undefined) {
    const taskId = state.sent.get(`${chatId}:${inbound.replyToMessageId}`);
    if (taskId !== undefined && state.tasks.has(taskId)) return taskId;
  }
  return undefined;
}

/** Unfinished tasks of one chat, oldest first. */
export function openTasks(state: State, chatId: number): Task[] {
  return [...state.tasks.values()].filter((task) => task.channel.chatId === chatId && isOpen(task));
}

export async function resolve(inbound: Inbound, state: State, judge: Judge | undefined): Promise<Resolution> {
  const hit = direct(inbound, state);
  if (hit !== undefined) return { kind: 'existing', taskId: hit };

  const open = openTasks(state, inbound.channel.chatId);
  if (open.length === 0) return { kind: 'new' };

  const ask: Resolution = { kind: 'ask', candidates: open.map((task) => task.id) };
  // A bare yes or no names no task: guessing one could approve the wrong task's stop.
  if (!judge || (open.length >= 2 && bareYesNo(inbound.text))) return ask;

  let verdict: { taskId?: TaskId; confidence: number };
  try {
    verdict = await judge.whichTask(inbound.text, open);
  } catch (err) {
    console.error('The judge could not place a message; asking the person instead:', err);
    return ask;
  }
  if (verdict.confidence < CONFIDENT) return ask;
  const { taskId } = verdict;
  if (taskId === undefined) return { kind: 'new' };
  return open.some((task) => task.id === taskId) ? { kind: 'existing', taskId } : ask;
}
