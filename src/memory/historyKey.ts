// Conversation history is stored sealed with AES-256-GCM when BROWSY_HISTORY_KEY is set. The key comes from
// the live env file only, never from the data folder or the database, so a copy of either alone reads nothing.
// A sealed text is "enc:v1:" and base64 of iv (12 bytes), tag (16) and ciphertext. The chat id is bound in as
// associated data, so one person's sealed line moved into another's history does not open.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** 32 bytes. Never logged, never in an error message. */
export type HistoryKey = Buffer & { readonly __historyKey: unique symbol };

const MARK = 'enc:v1:';

/** The key from its env text: 32 bytes as base64 or hex. A wrong value says what is wrong, never what it was. */
export function parseHistoryKey(text: string): HistoryKey {
  const value = text.trim();
  const bytes = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, 'hex') : /^[A-Za-z0-9+/]{43}=?$/.test(value) ? Buffer.from(value, 'base64') : undefined;
  if (bytes?.length !== 32) throw new Error('BROWSY_HISTORY_KEY must be 32 bytes, as 64 hex digits or 44 base64 characters (node scripts/history-key.ts makes one).');
  return bytes as HistoryKey;
}

/** A fresh key in the form BROWSY_HISTORY_KEY takes. */
export const newHistoryKey = (): string => randomBytes(32).toString('base64');

export function seal(key: HistoryKey, chatId: number, text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(String(chatId)));
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return MARK + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

export const isSealed = (stored: string): boolean => stored.startsWith(MARK);

/**
 * The text of a stored line: a plaintext line as it is, a sealed one opened. Undefined: sealed and it does not
 * open here (no key, another key, or another person's line), so the line is left out rather than shown as ciphertext.
 */
export function unseal(key: HistoryKey | undefined, chatId: number, stored: string): string | undefined {
  if (!isSealed(stored)) return stored;
  if (!key) return undefined;
  try {
    const raw = Buffer.from(stored.slice(MARK.length), 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(String(chatId)));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}
