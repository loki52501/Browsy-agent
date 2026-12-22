// Browsy's append-only stores on Postgres, used when DATABASE_URL is set: the event log (tasks), and
// the logs under the recipe library with its site notes, the flags, the fixes and the baselines. Each is
// read whole when it opens, like its file, and kept in memory from then on; an append changes memory at
// once and is written to its table behind it, one write after another in append order. `flush` waits
// for the writes so far, so the service can stop without losing one.
import type { Baseline, Event, Fix, Flag } from './contracts.ts';
import type { LibraryEntry } from './recipes/library.ts';
import type { Postgres } from './postgres.ts';
import type { EventLog } from './store.ts';
import type { Log } from './watch/jsonl.ts';

export type Flushing = { flush(): Promise<void> };

/** The tables, one per log. Recipes and site notes are shared by everyone; events carry the chat id of their person. */
export const PG_TABLES = {
  events: 'browsy_events',
  recipes: 'browsy_recipes',
  flags: 'browsy_flags',
  fixes: 'browsy_fixes',
  baselines: 'browsy_baselines',
} as const;

/** What a line of each line log holds. */
type Lines = { recipes: LibraryEntry; flags: Flag; fixes: Fix; baselines: Baseline };

/** `table` names another table than the kind's own (tests). */
type Options = { table?: string; onError?: (error: unknown) => void };

/** A table name goes into SQL text, so only plain names are taken. */
function tableName(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`"${name}" is not a table name Browsy uses.`);
  return name;
}

function writer(db: Postgres, table: string, onError: Options['onError']): { write(text: string, values: unknown[]): void; flush(): Promise<void> } {
  const report = onError ?? ((error: unknown) => console.error(`A write to ${table} failed:`, error instanceof Error ? error.message : error));
  let tail = Promise.resolve();
  return {
    write(text, values) {
      tail = tail.then(() => db.query(text, values)).then(() => undefined, report);
    },
    flush: () => tail,
  };
}

/** One of the line logs (recipes, flags, fixes, baselines): a row per line, oldest first by id. */
export async function openPgLog<K extends keyof Lines>(db: Postgres, kind: K, opts: Options = {}): Promise<Log<Lines[K]> & Flushing> {
  type T = Lines[K];
  const name = tableName(opts.table ?? PG_TABLES[kind]);
  await db.query(`create table if not exists ${name} (id bigserial primary key, entry jsonb not null, at timestamptz not null default now())`);
  const { rows } = await db.query<{ entry: T }>(`select entry from ${name} order by id`);
  const lines = rows.map((row) => row.entry);
  const { write, flush } = writer(db, name, opts.onError);
  return {
    read: () => structuredClone(lines),
    append(entry) {
      lines.push(structuredClone(entry));
      write(`insert into ${name} (entry) values ($1)`, [JSON.stringify(entry)]);
    },
    flush,
  };
}

export const eventsTable = (name: string = PG_TABLES.events): string => {
  const table = tableName(name);
  return `create table if not exists ${table} (
  seq bigint primary key,
  ts bigint not null,
  type text not null,
  task_id text,
  chat_id bigint,
  event jsonb not null
);
create index if not exists ${table}_chat_id on ${table} (chat_id, seq);`;
};

/** The event log: a row per event keyed by seq, with its task and its person's chat id (null for an event of no task). */
export async function openPgEventLog(db: Postgres, opts: Options = {}): Promise<EventLog & Flushing> {
  const name = tableName(opts.table ?? PG_TABLES.events);
  await db.query(eventsTable(name));
  const { rows } = await db.query<{ event: Event }>(`select event from ${name} order by seq`);
  const { write, flush } = writer(db, name, opts.onError);
  return {
    read: () => rows.map((row) => row.event),
    append(event, chatId) {
      write(`insert into ${name} (seq, ts, type, task_id, chat_id, event) values ($1, $2, $3, $4, $5, $6)`, [
        event.seq,
        event.ts,
        event.type,
        'taskId' in event ? event.taskId : null,
        chatId ?? null,
        JSON.stringify(event),
      ]);
    },
    flush,
  };
}
