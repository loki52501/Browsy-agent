// Embeds the notes and history that were there before embedding started (the service embeds only new
// history). Run once, when the owner says so:
//
//   node scripts/embed-backfill.ts /home/admin/browsy-live/browsy.env
//
// The texts are scrubbed and sent to OpenAI's text-embedding-3-large. Prints counts only.
import { EMBEDDING_TABLES, openAiEmbedder, startEmbedding } from '../src/memory/embeddings.ts';
import { parseHistoryKey, unseal } from '../src/memory/historyKey.ts';
import { openPostgres } from '../src/postgres.ts';

const envFile = process.argv[2];
if (!envFile) throw new Error('usage: node scripts/embed-backfill.ts <live env file>');
process.loadEnvFile(envFile);
if (!process.env.DATABASE_URL || !process.env.OPENAI_API_KEY) throw new Error('DATABASE_URL and OPENAI_API_KEY must be set in the env file.');
const db = await openPostgres(process.env.DATABASE_URL);
await db.query(EMBEDDING_TABLES);
await db.query("insert into browsy_embed_state (key, value) values ('history_floor', 0) on conflict (key) do update set value = 0");
const embedding = startEmbedding({ db, embedder: openAiEmbedder({ apiKey: process.env.OPENAI_API_KEY, ...(process.env.OPENAI_BASE_URL ? { baseUrl: process.env.OPENAI_BASE_URL } : {}) }), plain: (stored, chatId) => unseal(process.env.BROWSY_HISTORY_KEY?.trim() ? parseHistoryKey(process.env.BROWSY_HISTORY_KEY) : undefined, chatId, stored), everyMs: 3_600_000, log: console.error });
let total = 0;
for (let n = await embedding.round(); n > 0; n = await embedding.round()) {
  total += n;
  console.log(`embedded ${total} so far`);
}
embedding.stop();
const { rows } = await db.query<{ notes: string; history: string }>('select (select count(*) from browsy_note_embeddings) as notes, (select count(*) from browsy_history_embeddings) as history');
console.log(`Done: ${total} this run. Now browsy_note_embeddings ${rows[0]?.notes}, browsy_history_embeddings ${rows[0]?.history}.`);
await db.close();
