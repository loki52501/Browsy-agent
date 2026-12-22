// Recall by meaning: an embedding for each note and each history item, per person, in Postgres with
// pgvector. Embedding happens in the background (never on a live request's path); a search embeds only
// the query. Every text is scrubbed before it leaves the machine, and every query names the chat id.
import { scrubString } from '../monitor/scrub.ts';
import type { Postgres, Query } from '../postgres.ts';

/** OpenAI text-embedding-3-large at its full size. No shortened vectors are asked for. */
export const EMBEDDING_MODEL = 'text-embedding-3-large';
export const DIMENSIONS = 3072;
/** The model reads at most 8,191 tokens; a long item is cut well before that. */
const MAX_CHARS = 20_000;
/** Shorter than this, an item means nothing on its own (an "ok", a bare tool name): words find it. */
const MIN_CHARS = 12;
const BATCH = 64;

export type Embedder = { embed(texts: string[], signal?: AbortSignal): Promise<number[][]> };

/** What goes to the provider: the scrubbed text, cut to the model's size. */
export const outbound = (text: string): string =>
  scrubString(text)
    // A password written out ("password: x", "pwd=x") is not the scrubber's shape of a key: removed here too.
    .replace(/\b(pass(?:word|code|phrase)?|pwd)\b(\s*[:=]\s*|\s+is\s+)\S+/gi, '$1$2[removed]')
    .slice(0, MAX_CHARS);

export function openAiEmbedder(opts: { apiKey: string; baseUrl?: string }): Embedder {
  const url = (opts.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '') + '/embeddings';
  return {
    async embed(texts, signal) {
      if (texts.length === 0) return [];
      const res = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: EMBEDDING_MODEL, input: texts.map(outbound) }),
        ...(signal ? { signal } : {}),
      });
      const body = (await res.json().catch(() => null)) as { data?: { index: number; embedding: number[] }[]; error?: { code?: string; type?: string } } | null;
      // Only the code: the provider's message can echo part of the key.
      if (!res.ok || !body?.data) throw new Error(`Embedding call failed: HTTP ${res.status}${body?.error ? ` (${body.error.code ?? body.error.type ?? 'error'})` : ''}`);
      const out: number[][] = [];
      for (const row of body.data) out[row.index] = row.embedding;
      if (out.length !== texts.length || out.some((e) => !e || e.length !== DIMENSIONS)) throw new Error(`Embedding call returned ${out.length} vectors for ${texts.length} texts, not all of ${DIMENSIONS} numbers.`);
      return out;
    },
  };
}

/**
 * The embedding tables. Exact search, no approximate index: pgvector indexes `vector` up to 2,000
 * dimensions (halfvec up to 4,000), and 3,072 is searched exactly, filtered by chat id.
 */
export const EMBEDDING_TABLES = `
create extension if not exists vector;
create table if not exists browsy_note_embeddings (
  chat_id bigint not null,
  path text not null,
  revision integer not null,
  embedding vector(${DIMENSIONS}),
  primary key (chat_id, path)
);
create table if not exists browsy_history_embeddings (
  history_id bigint primary key references browsy_history (id) on delete cascade,
  chat_id bigint not null,
  embedding vector(${DIMENSIONS})
);
create index if not exists browsy_history_embeddings_chat on browsy_history_embeddings (chat_id);
create table if not exists browsy_embed_state (
  key text primary key,
  value bigint not null
);
`;

const literal = (v: number[]): string => `[${v.join(',')}]`;

/** Embeddings of one person, searched for that person only. */
export function meaningOf(db: Postgres, embedder: Embedder, chatId: number) {
  const queryVector = async (text: string): Promise<string> => literal((await embedder.embed([text]))[0]!);
  return {
    /** Note paths nearest the query, nearest first. */
    async notes(query: string, limit = 10): Promise<string[]> {
      const v = await queryVector(query);
      const { rows } = await db.query<{ path: string }>(
        'select path from browsy_note_embeddings where chat_id = $1 and embedding is not null order by embedding <=> $2::vector limit $3',
        [chatId, v, limit],
      );
      return rows.map((r) => r.path);
    },
    /** History row ids nearest the query, nearest first. */
    async history(query: string, limit = 10): Promise<number[]> {
      const v = await queryVector(query);
      const { rows } = await db.query<{ id: string }>(
        'select history_id as id from browsy_history_embeddings where chat_id = $1 and embedding is not null order by embedding <=> $2::vector limit $3',
        [chatId, v, limit],
      );
      return rows.map((r) => Number(r.id));
    },
  };
}

export type MeaningSearch = ReturnType<typeof meaningOf>;

/**
 * The background embedder: every few seconds it embeds a batch of what has no embedding yet: notes that
 * changed, and history after the starting point (history from before the first start waits for the backfill
 * command). A failed call is logged and the batch tried again on a later round; nothing waits on it.
 */
export function startEmbedding(opts: {
  db: Postgres;
  embedder: Embedder;
  /** Each history row's text as it was meant (history may be stored encrypted); undefined when it cannot be read. */
  plain: (stored: string, chatId: number) => string | undefined;
  everyMs?: number;
  log?: (line: string) => void;
}): { round(): Promise<number>; stop(): void } {
  const { db, embedder } = opts;
  const log = opts.log ?? ((line) => console.error(line));
  let running = false;
  let stopped = false;

  const floor = async (q: Query): Promise<number> => {
    // The first start marks where new history begins; the backfill command sets it to 0.
    await q("insert into browsy_embed_state (key, value) select 'history_floor', coalesce(max(id), 0) from browsy_history on conflict (key) do nothing");
    const { rows } = await q<{ value: string }>("select value from browsy_embed_state where key = 'history_floor'");
    return Number(rows[0]?.value ?? 0);
  };

  async function round(): Promise<number> {
    if (running || stopped) return 0;
    running = true;
    try {
      let done = 0;
      const from = await floor(db.query);
      const history = await db.query<{ id: string; chat_id: string; text: string }>(
        'select h.id, h.chat_id, h.text from browsy_history h left join browsy_history_embeddings e on e.history_id = h.id where e.history_id is null and h.id > $1 order by h.id limit $2',
        [from, BATCH],
      );
      if (history.rows.length > 0) {
        const items = history.rows.map((r) => ({ id: Number(r.id), chatId: Number(r.chat_id), text: opts.plain(r.text, Number(r.chat_id)) ?? '' }));
        const meaningful = items.filter((i) => i.text.trim().length >= MIN_CHARS);
        const vectors = await embedder.embed(meaningful.map((i) => i.text));
        const byId = new Map(meaningful.map((i, n) => [i.id, vectors[n]!]));
        await db.transaction(async (q) => {
          for (const item of items) {
            const v = byId.get(item.id);
            // A row too short to mean anything is marked with no embedding, so it is not tried again.
            await q('insert into browsy_history_embeddings (history_id, chat_id, embedding) values ($1, $2, $3::vector) on conflict (history_id) do nothing', [item.id, item.chatId, v ? literal(v) : null]);
          }
        });
        done += items.length;
      }
      const notes = await db.query<{ chat_id: string; path: string; content: string; revision: number }>(
        `select u.chat_id, n.key as path, n.value->>'content' as content, (n.value->>'revision')::int as revision
           from browsy_users u cross join lateral jsonb_each(u.doc->'notes') n
           left join browsy_note_embeddings e on e.chat_id = u.chat_id and e.path = n.key
          where e.path is null or e.revision <> (n.value->>'revision')::int
          limit $1`,
        [BATCH],
      );
      if (notes.rows.length > 0) {
        const vectors = await embedder.embed(notes.rows.map((n) => `${n.path}\n${n.content}`));
        await db.transaction(async (q) => {
          for (const [i, n] of notes.rows.entries()) {
            await q(
              'insert into browsy_note_embeddings (chat_id, path, revision, embedding) values ($1, $2, $3, $4::vector) on conflict (chat_id, path) do update set revision = excluded.revision, embedding = excluded.embedding',
              [Number(n.chat_id), n.path, n.revision, literal(vectors[i]!)],
            );
          }
        });
        done += notes.rows.length;
      }
      // A forgotten note's embedding goes with it.
      await db.query(`delete from browsy_note_embeddings e where not exists (select 1 from browsy_users u where u.chat_id = e.chat_id and u.doc->'notes' ? e.path)`);
      return done;
    } catch (error) {
      log(`Embedding round failed; it will be tried again: ${error instanceof Error ? scrubString(error.message).slice(0, 300) : String(error)}`);
      return 0;
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => void round(), opts.everyMs ?? 15_000);
  timer.unref();
  return {
    round,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
