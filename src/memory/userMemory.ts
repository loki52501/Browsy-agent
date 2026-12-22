// What Browsy keeps about one person, one person per chat id, in Postgres when DATABASE_URL is set,
// otherwise on the file store:
//   <dataDir>/users/<chatId>/user.json      profile, preferences, notes; rewritten whole, so forgetting really removes
//   <dataDir>/users/<chatId>/history.jsonl  what was said and done, one line per session item; append-only
// With a history key (BROWSY_HISTORY_KEY) each history text is sealed, on either store (src/memory/historyKey.ts).
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HistoryHit, Inbound, Item, Note, SessionId, UserMemory, UserProfile } from '../contracts.ts';
import type { Postgres } from '../postgres.ts';
import { seal, unseal, type HistoryKey } from './historyKey.ts';

/** Where the name question stands for a chat whose profile has no name yet. Absent: not asked. */
export type NameQuestion = { status: 'asked'; held?: Inbound } | { status: 'declined' };

export type UserStore = UserMemory & {
  /** Adds one session item to the history that `searchHistory` reads. */
  remember(session: SessionId, item: Item): Promise<void>;
  nameQuestion(): Promise<NameQuestion | undefined>;
  setNameQuestion(question: NameQuestion): Promise<void>;
  /** The history the dream job has not read yet, oldest first, and where its cursor goes once all of it is read. */
  unread(): Promise<{ lines: UnreadLine[]; end: number }>;
  /** The dream job's edits and its new cursor, in one write: all of them or none. Returns each target's value before. */
  dream(edits: MemoryEdit[], cursor: number): Promise<unknown[]>;
};

/** A note or a preference, as forget names it. */
export type MemoryTarget = { note: string } | { preference: string };
/** A note's content or a preference's value; null forgets it. */
export type MemoryEdit = { target: MemoryTarget; value: string | null };
/** One history line: its place in the whole history (the cursor counts these), its session and its item number there. */
export type UnreadLine = { index: number; session: SessionId; item: number; text: string; at: number };

type StoredNote = Omit<Note, 'path'>;
type UserFile = {
  profile: Omit<UserProfile, 'chatId'>;
  preferences: Record<string, unknown>;
  notes: Record<string, StoredNote>;
  nameQuestion?: NameQuestion;
  /** How many history lines the dream job has read. */
  dreamCursor?: number;
};
type HistoryLine = { session: SessionId; text: string; at: number; id?: number };

/** The most hits one history search returns, newest first. */
const HISTORY_HITS = 20;
const SNIPPET_CHARS = 200;

/** Where one person's memory is kept: their record (profile, preferences, notes) and their history. */
type Backend = {
  read(): Promise<UserFile>;
  /** Reads the record, applies `apply` and writes it back, with no other change in between. */
  change<T>(apply: (user: UserFile) => T): Promise<T>;
  append(line: HistoryLine): Promise<void>;
  /** The whole history, oldest first. */
  lines(): Promise<HistoryLine[]>;
  /** Search by meaning (Postgres with embeddings): note paths and history row ids, nearest first. */
  meaning?: { notes(query: string): Promise<string[]>; history(query: string): Promise<number[]> };
};

const EMPTY = (): UserFile => ({ profile: {}, preferences: {}, notes: {} });

/** One person's memory on the file store: <dataDir>/users/<chatId>/. */
export function openUserMemory(opts: { dataDir: string; chatId: number; now?: () => number; key?: HistoryKey }): UserStore {
  const dir = join(opts.dataDir, 'users', String(opts.chatId));
  const file = join(dir, 'user.json');
  const historyFile = join(dir, 'history.jsonl');

  // Every call reads the file and writes it back without awaiting in between, so two agents
  // working for the same person never overwrite each other's change.
  function read(): UserFile {
    if (!existsSync(file)) return EMPTY();
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as UserFile;
    } catch (err) {
      throw new Error(`${file} is not valid JSON; refusing to start this person's memory over`, { cause: err });
    }
  }

  return memoryOn(opts.chatId, opts.now ?? Date.now, opts.key, {
    read: async () => read(),
    async change(apply) {
      const user = read();
      const result = apply(user);
      mkdirSync(dir, { recursive: true });
      // Written beside the file and renamed over it, so a crash never leaves half a file.
      const draft = `${file}.${process.pid}.tmp`;
      writeFileSync(draft, JSON.stringify(user, null, 2) + '\n');
      renameSync(draft, file);
      return result;
    },
    async append(line) {
      mkdirSync(dir, { recursive: true });
      // The line break goes first, so a line cut short by a crash never runs into the next one.
      appendFileSync(historyFile, '\n' + JSON.stringify(line));
    },
    async lines() {
      if (!existsSync(historyFile)) return [];
      return readFileSync(historyFile, 'utf8').split('\n').flatMap((line) => parseLine(line) ?? []);
    },
  });
}

/** The tables of user memory in Postgres: one record per chat id, and the history, one row per item. */
export const USER_TABLES = `
create table if not exists browsy_users (
  chat_id bigint primary key,
  doc jsonb not null,
  updated_at timestamptz not null default now()
);
create table if not exists browsy_history (
  id bigserial primary key,
  chat_id bigint not null,
  session text not null,
  text text not null,
  at bigint not null
);
create index if not exists browsy_history_chat on browsy_history (chat_id, id);
`;

/** One person's memory in Postgres. Every query names the chat id, so no call reaches another person's rows. */
export function openPgUserMemory(opts: { db: Postgres; chatId: number; now?: () => number; key?: HistoryKey; meaning?: Backend['meaning'] }): UserStore {
  const { db, chatId } = opts;
  return memoryOn(chatId, opts.now ?? Date.now, opts.key, {
    ...(opts.meaning ? { meaning: opts.meaning } : {}),
    async read() {
      const { rows } = await db.query<{ doc: UserFile }>('select doc from browsy_users where chat_id = $1', [chatId]);
      return rows[0]?.doc ?? EMPTY();
    },
    change: (apply) =>
      db.transaction(async (query) => {
        // The row is made if missing and then locked, so two agents for the same person take turns.
        await query('insert into browsy_users (chat_id, doc) values ($1, $2) on conflict (chat_id) do nothing', [chatId, EMPTY()]);
        const { rows } = await query<{ doc: UserFile }>('select doc from browsy_users where chat_id = $1 for update', [chatId]);
        const user = rows[0]?.doc ?? EMPTY();
        const result = apply(user);
        await query('update browsy_users set doc = $2, updated_at = now() where chat_id = $1', [chatId, user]);
        return result;
      }),
    async append(line) {
      await db.query('insert into browsy_history (chat_id, session, text, at) values ($1, $2, $3, $4)', [chatId, line.session, line.text, line.at]);
    },
    async lines() {
      const { rows } = await db.query<{ id: string; session: string; text: string; at: string }>('select id, session, text, at from browsy_history where chat_id = $1 order by id', [chatId]);
      return rows.map((row) => ({ id: Number(row.id), session: row.session as SessionId, text: row.text, at: Number(row.at) }));
    },
  });
}

/** One person's memory, the same on either store. History texts are sealed with `key` when there is one. */
function memoryOn(chatId: number, now: () => number, key: HistoryKey | undefined, store: Backend): UserStore {
  const profileOf = (user: UserFile): UserProfile => ({ chatId, ...user.profile });
  const valueOf = (user: UserFile, target: MemoryTarget): unknown => ('note' in target ? user.notes[target.note]?.content : user.preferences[target.preference]) ?? null;
  const put = (user: UserFile, { target, value }: MemoryEdit): void => {
    if ('note' in target) {
      const before = user.notes[target.note];
      // The same content again is the same note, so a repeated write does not count as a revision.
      if (value === null) delete user.notes[target.note];
      else if (before?.content !== value) user.notes[target.note] = { content: value, revision: (before?.revision ?? 0) + 1, updatedAt: now() };
    } else if (value === null) delete user.preferences[target.preference];
    else user.preferences[target.preference] = value;
  };

  return {
    async getProfile() {
      return profileOf(await store.read());
    },
    async setProfile(patch) {
      return store.change((user) => {
        const { name, callMe } = { ...user.profile, ...patch };
        user.profile = { ...(name ? { name } : {}), ...(callMe ? { callMe } : {}) };
        if (name) delete user.nameQuestion;
        return profileOf(user);
      });
    },

    async preferences() {
      return (await store.read()).preferences;
    },
    async setPreference(key, value) {
      await store.change((user) => {
        user.preferences[key] = value;
      });
    },

    async searchNotes(query) {
      const terms = termsOf(query);
      const all = Object.entries((await store.read()).notes).map(([path, note]): Note => ({ path, ...note }));
      const byWords = all.filter((note) => matches(`${note.path}\n${note.content}`, terms)).sort((a, b) => b.updatedAt - a.updatedAt);
      // By meaning first, then by matching words; with no embeddings (or the call failing), by words alone.
      const near = terms.length > 0 ? await nearest(() => store.meaning?.notes(query)) : [];
      const byMeaning = near.flatMap((path) => all.filter((note) => note.path === path));
      return [...byMeaning, ...byWords.filter((note) => !near.includes(note.path))];
    },
    async readNote(path) {
      const note = (await store.read()).notes[path];
      return note && { path, ...note };
    },
    async writeNote(path, content) {
      if (!path.trim()) throw new Error('A note needs a path, such as "sites/cleartrip".');
      return store.change((user) => {
        put(user, { target: { note: path }, value: content });
        return { path, ...user.notes[path]! };
      });
    },

    async searchHistory(query) {
      const terms = termsOf(query);
      if (terms.length === 0) return [];
      const near = await nearest(() => store.meaning?.history(query));
      const seen = new Map<SessionId, number>();
      const hits: HistoryHit[] = [];
      const byMeaning = new Map<number, HistoryHit>();
      for (const entry of await store.lines()) {
        const item = seen.get(entry.session) ?? 0;
        seen.set(entry.session, item + 1);
        const text = unseal(key, chatId, entry.text);
        if (text === undefined) continue;
        const hit = { session: entry.session, item, snippet: snippet(text, terms) };
        if (entry.id !== undefined && near.includes(entry.id)) byMeaning.set(entry.id, hit);
        else if (matches(text, terms)) hits.push(hit);
      }
      // By meaning first (nearest first), then by matching words, newest first.
      return [...near.flatMap((id) => byMeaning.get(id) ?? []), ...hits.reverse()].slice(0, HISTORY_HITS);
    },
    async remember(session, item) {
      const text = textOf(item);
      await store.append({ session, text: key ? seal(key, chatId, text) : text, at: item.at });
    },

    async forget(target) {
      await store.change((user) => put(user, { target, value: null }));
    },

    async unread() {
      const [user, all] = await Promise.all([store.read(), store.lines()]);
      const seen = new Map<SessionId, number>();
      const lines: UnreadLine[] = [];
      for (const [index, entry] of all.entries()) {
        const item = seen.get(entry.session) ?? 0;
        seen.set(entry.session, item + 1);
        if (index < (user.dreamCursor ?? 0)) continue;
        const text = unseal(key, chatId, entry.text);
        if (text?.trim()) lines.push({ index, session: entry.session, item, text, at: entry.at });
      }
      return { lines, end: all.length };
    },
    dream(edits, cursor) {
      return store.change((user) => {
        const before = edits.map((edit) => {
          const was = valueOf(user, edit.target);
          put(user, edit);
          return was;
        });
        user.dreamCursor = Math.max(user.dreamCursor ?? 0, cursor);
        return before;
      });
    },

    async nameQuestion() {
      return (await store.read()).nameQuestion;
    },
    async setNameQuestion(question) {
      await store.change((user) => {
        user.nameQuestion = question;
      });
    },
  };
}

/** The search by meaning's answer, or none when it is not there or fails: then words alone decide. */
async function nearest<T>(search: () => Promise<T[]> | undefined): Promise<T[]> {
  try {
    return (await search()) ?? [];
  } catch (error) {
    console.error(`Search by meaning failed; matching words instead: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
    return [];
  }
}

/** The words of an item a person could search for. Sealed reasoning is opaque, so it has none. */
function textOf(item: Item): string {
  switch (item.kind) {
    case 'message':
    case 'summary':
      return item.text;
    case 'tool_call':
      return `${item.name} ${JSON.stringify(item.args)}`;
    case 'tool_result':
      return resultText(item.result);
    case 'reasoning':
      return '';
  }
}

function resultText(result: Extract<Item, { kind: 'tool_result' }>['result']): string {
  switch (result.kind) {
    case 'ok':
      return result.output;
    case 'error':
      return result.message;
    case 'needs_you':
      return result.question;
    case 'later':
      return '';
  }
}

/** A line cut short by a crash is skipped; every whole line still counts. */
function parseLine(line: string): HistoryLine | undefined {
  if (!line.trim()) return undefined;
  try {
    return JSON.parse(line) as HistoryLine;
  } catch {
    return undefined;
  }
}

function termsOf(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** Plain text match: every word of the query appears somewhere, in any letter case. */
function matches(text: string, terms: string[]): boolean {
  const lower = text.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

function snippet(text: string, terms: string[]): string {
  const at = Math.max(0, text.toLowerCase().indexOf(terms[0] ?? ''));
  const start = Math.max(0, at - SNIPPET_CHARS / 4);
  const end = Math.min(text.length, start + SNIPPET_CHARS);
  const cut = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${cut}${end < text.length ? '…' : ''}`;
}

