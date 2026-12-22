// The event log: append-only, on a JSONL file, a Postgres table (src/pgLog.ts) or in memory only, replayed into State on open.
import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync } from 'node:fs';
import { dirname } from 'node:path';
import { initialState, reduce } from './state.ts';
import type { Event, EventStore, ModelChoice, Role, State } from './contracts.ts';

/** Where the events are kept. `chatId` is the person the event is about, when it is about one. */
export type EventLog = {
  read(): Event[];
  append(event: Event, chatId: number | undefined): void;
};

/** The person an event is about: its own chat, or its task's. Undefined for an event of no person, such as a model change. */
export function chatIdOf(event: Event, state: State): number | undefined {
  if ('channel' in event) return event.channel.chatId;
  if ('chatId' in event) return event.chatId;
  return 'taskId' in event ? state.tasks.get(event.taskId)?.channel.chatId : undefined;
}

/** Kept in `file`, or in `log`, or in memory without either. */
export function openStore(opts: { file?: string; log?: EventLog; defaults: Record<Role, ModelChoice>; now?: () => number }): EventStore {
  const kept = opts.log ?? (opts.file ? fileEventLog(opts.file) : undefined);
  const now = opts.now ?? Date.now;
  const log = kept?.read() ?? [];
  const state = initialState(opts.defaults);
  for (const event of log) reduce(state, event);
  let seq = log.reduce((max, event) => Math.max(max, event.seq), 0);

  const listeners = new Set<(event: Event) => void>();
  // Events appended by a listener wait here, so every listener sees events in seq order.
  const queue: Event[] = [];
  let dispatching = false;

  function dispatch(event: Event): void {
    queue.push(event);
    if (dispatching) return;
    dispatching = true;
    try {
      for (let next = queue.shift(); next; next = queue.shift()) {
        for (const listener of [...listeners]) {
          try {
            listener(next);
          } catch (err) {
            console.error(`An event listener failed on event ${next.seq} (${next.type}):`, err);
          }
        }
      }
    } finally {
      dispatching = false;
    }
  }

  return {
    append(body) {
      const event: Event = { ...body, seq: seq + 1, ts: now() };
      kept?.append(event, chatIdOf(event, state));
      seq = event.seq;
      log.push(event);
      reduce(state, event);
      dispatch(event);
      return event;
    },
    state: () => state,
    events(filter = {}) {
      const { taskId, afterSeq } = filter;
      return log.filter(
        (event) =>
          (afterSeq === undefined || event.seq > afterSeq) &&
          (taskId === undefined || ('taskId' in event && event.taskId === taskId)),
      );
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function fileEventLog(file: string): EventLog {
  return { read: () => replay(file), append: (event) => appendFileSync(file, JSON.stringify(event) + '\n') };
}

/**
 * Reads the log. A damaged last line (a write cut short by a crash) is dropped and cut from the
 * file, so the next append starts on a clean line. A damaged line before it means the file was
 * edited or corrupted, and loading stops rather than silently losing history.
 */
function replay(file: string): Event[] {
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const last = lines.findLastIndex((line) => line.trim() !== '');
  const events: Event[] = [];
  for (let i = 0; i <= last; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as Event);
    } catch (err) {
      if (i < last) throw new Error(`${file} line ${i + 1} is not valid JSON; refusing to replay a damaged log`, { cause: err });
      truncateSync(file, Buffer.byteLength(lines.slice(0, i).map((kept) => kept + '\n').join('')));
      return events;
    }
  }
  if (last >= 0 && !text.endsWith('\n')) appendFileSync(file, '\n');
  return events;
}
