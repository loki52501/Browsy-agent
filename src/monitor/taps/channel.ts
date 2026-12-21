// The channel layer's taps. Inbound: each message is a `channel.in` span around the gateway's handling,
// named by its routing result, and it joins the trace of the one task it went to (the judge's calls
// that routed it come along). Outbound: each Telegram send and topic is a `channel.out` span. Channels
// say only types, ids, lengths and outcomes, never text. Ported from CATScan's channel taps; Browsy
// routes in the gateway, so the routing result is read from the events the gateway appended meanwhile.
import type { Channel, Event, EventStore, Inbound } from '../../contracts.ts';
import type { Telemetry } from '../Telemetry.ts';

const ROUTING_EVENTS = new Set<Event['type']>(['task.created', 'task.message', 'task.stop_requested', 'clarify.asked', 'clarify.resolved', 'settings.model']);

/** What the gateway did with a message, from the events it appended while handling it. */
export function routingOf(events: Event[]): { routing: string; taskId?: string; tasks: number } {
  const created = events.filter((e) => e.type === 'task.created');
  const first = created[0];
  if (first && 'taskId' in first) return created.length === 1 ? { routing: 'started_task', taskId: first.taskId, tasks: 1 } : { routing: 'started_tasks', tasks: created.length };
  const toTask = events.find((e) => e.type === 'task.message' || e.type === 'task.stop_requested');
  if (toTask && 'taskId' in toTask) return { routing: toTask.type === 'task.message' ? 'to_task' : 'stop', taskId: toTask.taskId, tasks: 0 };
  if (events.some((e) => e.type === 'clarify.asked')) return { routing: 'asked_which', tasks: 0 };
  if (events.some((e) => e.type === 'settings.model')) return { routing: 'model_changed', tasks: 0 };
  if (events.some((e) => e.type === 'clarify.resolved')) return { routing: 'set_aside', tasks: 0 };
  return { routing: 'replied', tasks: 0 };
}

/** The handler the channel calls for each message, timed and routed. Telegram handles one message at a time. */
export function traceInbound(handle: (message: Inbound) => Promise<void>, telemetry: Telemetry, store: EventStore): (message: Inbound) => Promise<void> {
  return (message) => {
    const text = message.text.trim();
    const attrs = {
      channel: message.channel.kind,
      chars: message.text.length,
      ...(text.startsWith('/') ? { command: (text.split(/\s+/)[0] ?? '').split('@')[0] } : {}),
      ...(message.replyToMessageId === undefined ? {} : { reply: true }),
      ...(message.channel.threadId === undefined ? {} : { thread: true }),
    };
    return telemetry.span({ kind: 'channel.in', name: message.channel.kind, agent: 'system', attrs }, async (span) => {
      const seen: Event[] = [];
      const unsubscribe = store.subscribe((event) => {
        if (ROUTING_EVENTS.has(event.type)) seen.push(event);
      });
      try {
        await handle(message);
      } finally {
        unsubscribe();
        const routed = routingOf(seen);
        span.set({ routing: routed.routing, ...(routed.tasks > 1 ? { tasks: routed.tasks } : {}) });
        if (routed.taskId) telemetry.joinTrace(routed.taskId);
      }
    });
  };
}

export function traceChannel(channel: Channel, telemetry: Telemetry): Channel {
  const kind = 'telegram';
  return {
    run: (onInbound, signal) => channel.run(onInbound, signal),
    send(to, text, opts) {
      const attrs = { channel: to.kind, chars: text.length, ...(opts?.replyTo === undefined ? {} : { reply: true }), ...(to.threadId === undefined ? {} : { thread: true }) };
      return telemetry.span({ kind: 'channel.out', name: 'send', agent: 'system', attrs }, async (span) => {
        const sent = await channel.send(to, text, opts);
        span.set({ messageId: sent.messageId });
        return sent;
      });
    },
    openThread(chatId, title) {
      return telemetry.span({ kind: 'channel.out', name: 'thread', agent: 'system', attrs: { channel: kind } }, async (span) => {
        const threadId = await channel.openThread(chatId, title);
        span.set({ opened: threadId !== undefined });
        return threadId;
      });
    },
  };
}
