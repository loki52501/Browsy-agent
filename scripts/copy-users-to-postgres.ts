// Copies the people's memory from the files (<dataDir>/users/<chatId>/user.json and history.jsonl) into
// Postgres, and leaves the files where they are. A person already in the tables is left as it is, so the
// copy can be run again; history lines already copied are skipped. With BROWSY_HISTORY_KEY set, each history text
// is encrypted as it is copied. Prints names and counts only, never the database address or the key.
//
//   node scripts/copy-users-to-postgres.ts <dataDir> [env file with DATABASE_URL]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isSealed, parseHistoryKey, seal } from '../src/memory/historyKey.ts';
import { USER_TABLES } from '../src/memory/userMemory.ts';
import { openPostgres } from '../src/postgres.ts';

const [dataDir, envFile] = process.argv.slice(2);
if (!dataDir) throw new Error('usage: node scripts/copy-users-to-postgres.ts <dataDir> [env file]');
if (envFile) process.loadEnvFile(envFile);
const url = process.env.DATABASE_URL?.trim();
if (!url) throw new Error('DATABASE_URL is not set.');
const key = process.env.BROWSY_HISTORY_KEY?.trim() ? parseHistoryKey(process.env.BROWSY_HISTORY_KEY) : undefined;

const db = await openPostgres(url);
await db.query(USER_TABLES);
const usersDir = join(dataDir, 'users');
let people = 0;
let records = 0;
let lines = 0;
for (const name of existsSync(usersDir) ? readdirSync(usersDir) : []) {
  if (!/^-?\d+$/.test(name)) continue;
  const chatId = Number(name);
  people++;
  const userFile = join(usersDir, name, 'user.json');
  if (existsSync(userFile)) {
    const doc = JSON.parse(readFileSync(userFile, 'utf8'));
    const { rowCount } = await db.query('insert into browsy_users (chat_id, doc) values ($1, $2) on conflict (chat_id) do nothing', [chatId, doc]);
    records += rowCount ?? 0;
  }
  const historyFile = join(usersDir, name, 'history.jsonl');
  if (!existsSync(historyFile)) continue;
  // Lines already copied are skipped by count, so a run just before switching to Postgres adds only what came since.
  const { rows } = await db.query<{ n: string }>('select count(*) as n from browsy_history where chat_id = $1', [chatId]);
  const done = Number(rows[0]?.n ?? 0);
  const all = readFileSync(historyFile, 'utf8').split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line) as { session: string; text: string; at: number }];
    } catch {
      return [];
    }
  });
  const entries = all.slice(done);
  await db.transaction(async (query) => {
    for (const e of entries) {
      const text = key && !isSealed(e.text) ? seal(key, chatId, e.text) : e.text;
      await query('insert into browsy_history (chat_id, session, text, at) values ($1, $2, $3, $4)', [chatId, e.session, text, e.at]);
    }
  });
  lines += entries.length;
}
const totals = await db.query<{ users: string; history: string }>('select (select count(*) from browsy_users) as users, (select count(*) from browsy_history) as history');
console.log(`People in ${usersDir}: ${people}. Copied: ${records} records into browsy_users, ${lines} lines into browsy_history${key ? ', encrypted' : ''}.`);
console.log(`Now in the tables: browsy_users ${totals.rows[0]?.users} rows, browsy_history ${totals.rows[0]?.history} rows.`);
await db.close();
