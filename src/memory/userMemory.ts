// What Browsy keeps about one person, on the file store. One person per chat id:
//   <dataDir>/users/<chatId>/user.json      profile, preferences, notes; rewritten whole, so forgetting really removes
//   <dataDir>/users/<chatId>/history.jsonl  what was said and done, one line per session item; append-only
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HistoryHit, Inbound, Item, Note, SessionId, UserMemory, UserProfile } from '../contracts.ts';

/** Where the name question stands for a chat whose profile has no name yet. Absent: not asked. */
export type NameQuestion = { status: 'asked'; held?: Inbound } | { status: 'declined' };

export type UserStore = UserMemory & {
  /** Adds one session item to the history that `searchHistory` reads. */
  remember(session: SessionId, item: Item): Promise<void>;
  nameQuestion(): Promise<NameQuestion | undefined>;
  setNameQuestion(question: NameQuestion): Promise<void>;
};

type StoredNote = Omit<Note, 'path'>;
type UserFile = {
  profile: Omit<UserProfile, 'chatId'>;
  preferences: Record<string, unknown>;
  notes: Record<string, StoredNote>;
  nameQuestion?: NameQuestion;
};
type HistoryLine = { session: SessionId; text: string; at: number };

/** The most hits one history search returns, newest first. */
const HISTORY_HITS = 20;
const SNIPPET_CHARS = 200;

export function openUserMemory(opts: { dataDir: string; chatId: number; now?: () => number }): UserStore {
  const { chatId } = opts;
  const now = opts.now ?? Date.now;
  const dir = join(opts.dataDir, 'users', String(chatId));
  const file = join(dir, 'user.json');
  const historyFile = join(dir, 'history.jsonl');

  // Every call reads the file and writes it back without awaiting in between, so two agents
  // working for the same person never overwrite each other's change.
  function read(): UserFile {
    if (!existsSync(file)) return { profile: {}, preferences: {}, notes: {} };
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as UserFile;
    } catch (err) {
      throw new Error(`${file} is not valid JSON; refusing to start this person's memory over`, { cause: err });
    }
  }

  function change<T>(apply: (user: UserFile) => T): T {
    const user = read();
    const result = apply(user);
    mkdirSync(dir, { recursive: true });
    // Written beside the file and renamed over it, so a crash never leaves half a file.
    const draft = `${file}.${process.pid}.tmp`;
    writeFileSync(draft, JSON.stringify(user, null, 2) + '\n');
    renameSync(draft, file);
    return result;
  }

  const profileOf = (user: UserFile): UserProfile => ({ chatId, ...user.profile });

  return {
    async getProfile() {
      return profileOf(read());
    },
    async setProfile(patch) {
      return change((user) => {
        const { name, callMe } = { ...user.profile, ...patch };
        user.profile = { ...(name ? { name } : {}), ...(callMe ? { callMe } : {}) };
        if (name) delete user.nameQuestion;
        return profileOf(user);
      });
    },

    async preferences() {
      return read().preferences;
    },
    async setPreference(key, value) {
      change((user) => {
        user.preferences[key] = value;
      });
    },

    async searchNotes(query) {
      const terms = termsOf(query);
      return Object.entries(read().notes)
        .map(([path, note]): Note => ({ path, ...note }))
        .filter((note) => matches(`${note.path}\n${note.content}`, terms))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async readNote(path) {
      const note = read().notes[path];
      return note && { path, ...note };
    },
    async writeNote(path, content) {
      if (!path.trim()) throw new Error('A note needs a path, such as "sites/cleartrip".');
      return change((user) => {
        const before = user.notes[path];
        // The same content again is the same note, so a repeated write does not count as a revision.
        const note = before?.content === content ? before : { content, revision: (before?.revision ?? 0) + 1, updatedAt: now() };
        user.notes[path] = note;
        return { path, ...note };
      });
    },

    async searchHistory(query) {
      const terms = termsOf(query);
      if (terms.length === 0 || !existsSync(historyFile)) return [];
      const seen = new Map<SessionId, number>();
      const hits: HistoryHit[] = [];
      for (const line of readFileSync(historyFile, 'utf8').split('\n')) {
        const entry = parseLine(line);
        if (!entry) continue;
        const item = seen.get(entry.session) ?? 0;
        seen.set(entry.session, item + 1);
        if (matches(entry.text, terms)) hits.push({ session: entry.session, item, snippet: snippet(entry.text, terms) });
      }
      return hits.reverse().slice(0, HISTORY_HITS);
    },
    async remember(session, item) {
      mkdirSync(dir, { recursive: true });
      const line: HistoryLine = { session, text: textOf(item), at: item.at };
      // The line break goes first, so a line cut short by a crash never runs into the next one.
      appendFileSync(historyFile, '\n' + JSON.stringify(line));
    },

    async forget(target) {
      change((user) => {
        if ('note' in target) delete user.notes[target.note];
        else delete user.preferences[target.preference];
      });
    },

    async nameQuestion() {
      return read().nameQuestion;
    },
    async setNameQuestion(question) {
      change((user) => {
        user.nameQuestion = question;
      });
    },
  };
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
