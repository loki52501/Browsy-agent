// Each person's logins, in a Notte vault of their own (https://docs.notte.cc/docs/logins/vaults, REST
// reference https://docs.notte.cc/docs/reference/api/vaults). One vault per chat, made the first time
// that chat's browser opens; its logins are keyed by the site's host. Which vault is whose is kept in a
// small JSON file beside the models file (mode 600: the docs say to keep a vault id secret).
//
//   POST /vaults/create {name}                          -> {vault_id, ...}
//   POST /vaults/{id}/credentials {url, credentials}    credentials: {username | email, password, mfa_secret?}
//   GET  /vaults/{id}                                   -> {credentials: [{url, username, email}]}, no passwords
//
// The vault holds only those fields: Notte answers 422 "extra_forbidden" to any other (tried).
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LoginFields } from '../channels/loginReply.ts';
import { hostOf } from '../tools/registry.ts';

export interface Vaults {
  /** The chat's vault id, made on first use. */
  vaultFor(chatId: number): Promise<string>;
  /** Which name the chat's vault holds for the site (its username or its email), or undefined when it has no login there. */
  stored(chatId: number, host: string): Promise<'username' | 'email' | undefined>;
  /** Puts the login into the chat's vault for the site, in place of any it had. */
  save(chatId: number, host: string, login: LoginFields): Promise<void>;
}

/** The same site, or one a subdomain of the other: Notte matches a login by its root domain. */
const sameSite = (a: string, b: string): boolean => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

export function notteVaults(opts: { apiKey: string; baseUrl?: string; file: string }): Vaults {
  const base = (opts.baseUrl ?? 'https://api.notte.cc').replace(/\/+$/, '');
  const headers = { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' };
  const ids = new Map<string, string>(existsSync(opts.file) ? Object.entries(JSON.parse(readFileSync(opts.file, 'utf8')) as Record<string, string>) : []);
  /** One creation per chat at a time, so two browsers opening at once make one vault. */
  const making = new Map<number, Promise<string>>();

  /** Notte's answer; a refusal says only its status, since a body may repeat what was sent. */
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!res.ok) throw new Error(`Notte vault: ${method} ${path.split('/').slice(0, 2).join('/')} answered HTTP ${res.status}.`);
    return res.json();
  };

  const keep = (): void => {
    mkdirSync(dirname(opts.file), { recursive: true });
    const tmp = `${opts.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(ids), null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, opts.file);
  };

  const vaultFor = (chatId: number): Promise<string> => {
    const held = ids.get(String(chatId));
    if (held) return Promise.resolve(held);
    let made = making.get(chatId);
    if (!made) {
      made = (async () => {
        const body = (await call('POST', '/vaults/create', { name: `browsy-${chatId}` })) as { vault_id?: unknown };
        if (typeof body.vault_id !== 'string' || !body.vault_id) throw new Error('Notte vault: the create response had no vault_id.');
        ids.set(String(chatId), body.vault_id);
        keep();
        return body.vault_id;
      })().finally(() => making.delete(chatId));
      making.set(chatId, made);
    }
    return made;
  };

  return {
    vaultFor,
    async stored(chatId, host) {
      const id = ids.get(String(chatId));
      if (!id) return undefined;
      const body = (await call('GET', `/vaults/${encodeURIComponent(id)}`)) as { credentials?: { url?: unknown; username?: unknown; email?: unknown }[] };
      const entry = (body.credentials ?? []).find((c) => typeof c.url === 'string' && sameSite(hostOf(c.url), hostOf(host)));
      if (!entry) return undefined;
      return typeof entry.email === 'string' && entry.email ? 'email' : 'username';
    },
    async save(chatId, host, login) {
      const id = await vaultFor(chatId);
      const credentials = {
        ...(login.email ? { email: login.email } : { username: login.username }),
        password: login.password,
        ...(login.mfaSecret ? { mfa_secret: login.mfaSecret } : {}),
      };
      await call('POST', `/vaults/${encodeURIComponent(id)}/credentials`, { url: `https://${hostOf(host)}/`, credentials });
    },
  };
}
