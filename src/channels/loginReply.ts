// A site's login, asked for in the chat and put straight into the person's vault. The log_in tool asks
// with loginQuestion; the person's reply is taken here, ahead of everything that records a message
// (CATScan's channel tap, the gateway, the event log, the person's history, the model): it goes to the
// vault, and those see only "Login saved for <site>.". Then the bot deletes the message, or says it
// could not, so the person can.
import type { ChannelRef, EventStore, Inbound, TaskControl } from '../contracts.ts';
import { direct } from '../resolver.ts';
import type { Vaults } from '../browser/notteVault.ts';

/** A login as the person gave it: an email or a username, a password, and a 2FA secret when the account has one. */
export type LoginFields = { username?: string; email?: string; password: string; mfaSecret?: string };

const ASKS = /^To log in to (\S+) I need its login\./;

/** The question for a site's login, its fields each on its own line as "Field: ". */
export function loginQuestion(host: string, opts: { code?: boolean } = {}): string {
  return [
    `To log in to ${host} I need its login. Reply to this message with it filled in:`,
    'Username or email: ',
    'Password: ',
    ...(opts.code ? ['2FA secret (the setup key of the authenticator app): '] : []),
    `It goes straight into your vault for ${host}, and I delete your message here. Next time on ${host} I log in from the vault without asking.`,
  ].join('\n');
}

/** The site a login question asks about, or undefined when the question is not one. */
export const loginAskedFor = (question: string | undefined): string | undefined => (question ? ASKS.exec(question)?.[1] : undefined);

/** The login in a reply of "Field: value" lines, or undefined when it holds no password and no name. */
export function parseLogin(text: string): LoginFields | undefined {
  let name: { value: string; email: boolean } | undefined;
  let password: string | undefined;
  let mfaSecret: string | undefined;
  // Fields one per line, or several on one line ("Username or email: x Password: y"): each known label starts a field.
  const LABEL = /\b(username or email|user ?name|e-?mail|login|account|password|passcode|pwd|2fa(?: secret)?|mfa(?: secret)?|otp|authenticator(?: secret)?|two.?factor(?: secret)?|setup key)\s*:/gi;
  const split = text.replace(LABEL, (label) => `\n${label}`);
  for (const line of split.split(/\r?\n/)) {
    const m = /^\s*([^:]{1,60}):(.*)$/.exec(line);
    if (!m) continue;
    const label = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (!value) continue;
    if (/2fa|mfa|otp|authenticator|two.?factor|setup key|secret/.test(label)) mfaSecret = value.replace(/\s+/g, '');
    else if (/pass|pwd/.test(label)) password = value;
    else if (/user|e-?mail|login|account|name/.test(label)) {
      const says = /e-?mail/.test(label) && !/user/.test(label) ? true : /user/.test(label) && !/e-?mail/.test(label) ? false : value.includes('@');
      name = { value, email: says };
    }
  }
  if (!password || !name) return undefined;
  return { ...(name.email ? { email: name.value } : { username: name.value }), password, ...(mfaSecret ? { mfaSecret } : {}) };
}

/**
 * Wraps the handler of each incoming message. A reply that holds a login while one of the chat's tasks
 * waits on a login question is taken here and never passed on; every other message goes on unchanged.
 */
export function loginDesk(deps: {
  store: EventStore;
  control: TaskControl;
  vaults: Vaults;
  /** Tells the person in their chat. */
  send: (to: ChannelRef, text: string) => Promise<unknown>;
  /** Deletes the person's message (Telegram's deleteMessage). */
  remove: (chatId: number, messageId: number) => Promise<void>;
}): (next: (message: Inbound) => Promise<void>) => (message: Inbound) => Promise<void> {
  /** The task that asked this chat for a login: the one replied to, else the latest to ask. */
  const askerOf = (inbound: Inbound) => {
    const state = deps.store.state();
    const asking = [...state.tasks.values()].filter((t) => t.channel.chatId === inbound.channel.chatId && t.status === 'waiting_user' && loginAskedFor(t.pendingQuestion));
    const replied = direct(inbound, state);
    return asking.find((t) => t.id === replied) ?? asking.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  };

  return (next) => async (inbound) => {
    const login = parseLogin(inbound.text);
    const task = login && askerOf(inbound);
    if (!login || !task) return next(inbound);
    const host = loginAskedFor(task.pendingQuestion)!;
    const chatId = inbound.channel.chatId;
    const saved = await deps.vaults.save(chatId, host, login).then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : 'the vault could not be reached'),
    );
    const deleted = await deps.remove(chatId, inbound.messageId).then(
      () => true,
      () => false,
    );
    const yours = deleted ? 'I deleted your message with it.' : 'I could not delete your message with it: please delete it yourself.';
    const told = saved === undefined ? `Login saved for ${host} in your vault. ${yours}` : `I could not save the login for ${host} in your vault (${saved}). Nothing was kept. ${yours}`;
    await deps.send(inbound.channel, told).catch((error: unknown) => console.error(`Could not tell chat ${chatId} about its login for ${host}:`, error instanceof Error ? error.message : String(error)));
    const text = saved === undefined ? `Login saved for ${host}.` : `The login for ${host} could not be saved in the vault (${saved}).`;
    deps.store.append({ type: 'task.message', taskId: task.id, text });
    deps.control.deliver(task.id, text, { direct: true });
  };
}
