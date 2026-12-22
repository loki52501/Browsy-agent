// Who Browsy serves: the chat ids in TELEGRAM_ALLOWED_CHAT_IDS, the owner, and the people the owner added
// with /user add (or scripts/users.ts). The added ones live in a small JSON file beside the models file,
// mode 600, so adding someone never means editing the env file. Removing someone stops serving them and
// keeps everything Browsy holds about them.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type AddedUser = { chatId: number; name?: string; addedAt: number };

export type Roster = {
  /** The owner: BROWSY_OWNER_CHAT_ID, else the first id of TELEGRAM_ALLOWED_CHAT_IDS. Absent: pairing mode. */
  readonly owner: number | undefined;
  /** Whether a message from this chat is served. Read from the file at each call, so a script's change applies at once. */
  allowed(chatId: number): boolean;
  /** Everyone served: the env ids (owner first) and then the added ones. */
  list(): { chatId: number; name?: string; from: 'env' | 'added' }[];
  add(chatId: number, name?: string): 'added' | 'already';
  remove(chatId: number): 'removed' | 'in_env' | 'absent';
};

/** The users file: BROWSY_USERS_FILE, else users.json beside BROWSY_MODELS_FILE, else allowed-users.json in the data folder. */
export function usersFileOf(env: Record<string, string | undefined>, dataDir: string): string {
  if (env.BROWSY_USERS_FILE) return env.BROWSY_USERS_FILE;
  return env.BROWSY_MODELS_FILE ? join(dirname(env.BROWSY_MODELS_FILE), 'users.json') : join(dataDir, 'allowed-users.json');
}

/** A Telegram chat id: a whole number, negative for a group. */
export function parseChatId(text: string | undefined): number | undefined {
  if (text === undefined || !/^-?\d{1,16}$/.test(text.trim())) return undefined;
  const id = Number(text.trim());
  return Number.isSafeInteger(id) && id !== 0 ? id : undefined;
}

export function openRoster(opts: { file: string; envIds: number[]; ownerId?: number; now?: () => number }): Roster {
  const owner = opts.ownerId ?? opts.envIds[0];
  const fixed = [...new Set([...(owner === undefined ? [] : [owner]), ...opts.envIds])];
  const now = opts.now ?? Date.now;
  const read = (): AddedUser[] => (existsSync(opts.file) ? parseFile(opts.file) : []);
  const write = (users: AddedUser[]): void => {
    mkdirSync(dirname(opts.file), { recursive: true });
    const draft = `${opts.file}.${process.pid}.tmp`;
    writeFileSync(draft, JSON.stringify(users, null, 2) + '\n', { mode: 0o600 });
    renameSync(draft, opts.file);
    chmodSync(opts.file, 0o600);
  };
  return {
    owner,
    allowed(chatId) {
      if (fixed.includes(chatId)) return true;
      try {
        return read().some((user) => user.chatId === chatId);
      } catch (error) {
        console.error(`Serving only the env file's chats: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
    list: () => [
      ...fixed.map((chatId) => ({ chatId, from: 'env' as const })),
      ...read()
        .filter((user) => !fixed.includes(user.chatId))
        .map((user) => ({ chatId: user.chatId, ...(user.name ? { name: user.name } : {}), from: 'added' as const })),
    ],
    add(chatId, name) {
      const users = read();
      if (fixed.includes(chatId) || users.some((user) => user.chatId === chatId)) return 'already';
      write([...users, { chatId, ...(name?.trim() ? { name: name.trim().slice(0, 64) } : {}), addedAt: now() }]);
      return 'added';
    },
    remove(chatId) {
      if (fixed.includes(chatId)) return 'in_env';
      const users = read();
      if (!users.some((user) => user.chatId === chatId)) return 'absent';
      write(users.filter((user) => user.chatId !== chatId));
      return 'removed';
    },
  };
}

function parseFile(file: string): AddedUser[] {
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error(`${file} must be a JSON list of {"chatId", "name"?, "addedAt"}.`);
  return parsed.flatMap((entry: unknown): AddedUser[] => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { chatId, name, addedAt } = entry as Record<string, unknown>;
    if (typeof chatId !== 'number' || !Number.isSafeInteger(chatId)) return [];
    return [{ chatId, ...(typeof name === 'string' && name ? { name } : {}), addedAt: typeof addedAt === 'number' ? addedAt : 0 }];
  });
}

/** The owner's /user and /users commands. Undefined: the message is not one of them, or not from the owner. */
export function userCommand(roster: Roster, chatId: number, text: string): string | undefined {
  const [head = '', verb, id, ...rest] = text.trim().split(/\s+/);
  const name = head.slice(1).split('@')[0]?.toLowerCase();
  if (name !== 'user' && name !== 'users') return undefined;
  if (roster.owner === undefined || chatId !== roster.owner) return undefined;
  if (name === 'users' || verb === 'list') {
    const lines = roster.list().map((user) => `${user.chatId}${user.name ? ` ${user.name}` : ''}${user.chatId === roster.owner ? ' (owner)' : user.from === 'env' ? ' (env file)' : ''}`);
    return ['People Browsy serves:', ...lines].join('\n');
  }
  const target = parseChatId(id);
  if ((verb !== 'add' && verb !== 'remove') || target === undefined) return USAGE;
  if (verb === 'add') {
    return roster.add(target, rest.join(' ')) === 'added'
      ? `Added ${target}. Browsy serves them from their next message, and asks their name first.`
      : `${target} is already served.`;
  }
  switch (roster.remove(target)) {
    case 'removed':
      return `Removed ${target}. Browsy no longer serves them; what it keeps about them stays.`;
    case 'in_env':
      return `${target} is in TELEGRAM_ALLOWED_CHAT_IDS (or is the owner), so only the env file can remove them.`;
    case 'absent':
      return `${target} was not added, so there is nothing to remove.`;
  }
}

const USAGE = 'Usage: /user add <chat id> [name], /user remove <chat id>, /users';
