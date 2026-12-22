// Copies the event log (<dataDir>/events.jsonl) and the watch logs (<dataDir>/watch/recipes.jsonl,
// flags.jsonl, fixes.jsonl, baselines.jsonl) into Postgres, and leaves the files where they are. An event
// already in the table (by seq) is skipped, and lines of a watch log already copied are skipped by count,
// so the copy can be run again. A damaged line is skipped. Prints names and counts only, never the database address.
//
//   node scripts/copy-stores-to-postgres.ts <dataDir> [env file with DATABASE_URL]
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { initialState, reduce } from '../src/state.ts';
import { chatIdOf } from '../src/store.ts';
import { eventsTable, openPgLog, PG_TABLES } from '../src/pgLog.ts';
import { openPostgres } from '../src/postgres.ts';
import type { Event, ModelChoice } from '../src/contracts.ts';

const [dataDir, envFile] = process.argv.slice(2);
if (!dataDir) throw new Error('usage: node scripts/copy-stores-to-postgres.ts <dataDir> [env file]');
if (envFile) process.loadEnvFile(envFile);
const url = process.env.DATABASE_URL?.trim();
if (!url) throw new Error('DATABASE_URL is not set.');

/** Every line of a JSONL file that parses, oldest first. Reads only: the file is not changed. */
function lines<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line) as T];
    } catch {
      return [];
    }
  });
}

const db = await openPostgres(url);
const count = async (table: string): Promise<number> => Number((await db.query<{ n: string }>(`select count(*) as n from ${table}`)).rows[0]?.n ?? 0);

// Events: replayed in order so each knows its person, as the store does when it appends.
await db.query(eventsTable());
const events = lines<Event>(join(dataDir, 'events.jsonl'));
const anyModel: ModelChoice = { endpoint: '', model: '' };
const state = initialState({ lead: anyModel, judge: anyModel });
let copiedEvents = 0;
await db.transaction(async (query) => {
  for (const event of events) {
    const chatId = chatIdOf(event, state);
    reduce(state, event);
    const { rowCount } = await query(`insert into ${PG_TABLES.events} (seq, ts, type, task_id, chat_id, event) values ($1, $2, $3, $4, $5, $6) on conflict (seq) do nothing`, [
      event.seq,
      event.ts,
      event.type,
      'taskId' in event ? event.taskId : null,
      chatId ?? null,
      JSON.stringify(event),
    ]);
    copiedEvents += rowCount ?? 0;
  }
});
console.log(`events.jsonl: ${events.length} events, ${copiedEvents} copied into ${PG_TABLES.events}; now ${await count(PG_TABLES.events)} rows.`);

for (const kind of ['recipes', 'flags', 'fixes', 'baselines'] as const) {
  const table = PG_TABLES[kind];
  // Opening the log makes its table; its lines so far say how many of the file's are already copied.
  const done = (await openPgLog(db, kind)).read().length;
  const all = lines<unknown>(join(dataDir, 'watch', `${kind}.jsonl`));
  const todo = all.slice(done);
  await db.transaction(async (query) => {
    for (const entry of todo) await query(`insert into ${table} (entry) values ($1)`, [JSON.stringify(entry)]);
  });
  console.log(`watch/${kind}.jsonl: ${all.length} lines, ${todo.length} copied into ${table}; now ${await count(table)} rows.`);
}
await db.close();
