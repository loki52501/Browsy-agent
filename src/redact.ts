// What the service writes to its log (the journal, under systemd) never holds a secret: every line
// is scrubbed of the values of the environment's keys and tokens, of Telegram bot-token URLs, of
// Notte session links (watch links and CDP addresses) and of anything shaped like an API key.
import { format } from 'node:util';

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASS\b|CREDENTIAL|DATABASE_URL/i;
const PATTERNS: Array<[RegExp, string]> = [
  // https://api.telegram.org/bot123:abc/getUpdates and bare 123456:AA… tokens
  [/bot\d{5,}:[A-Za-z0-9_-]{20,}/g, 'bot[token]'],
  [/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, '[bot token]'],
  // Notte watch links and CDP addresses, which let anyone with them see or drive the browser
  [/\b(?:https?|wss?):\/\/[^\s"'<>]*notte\.cc[^\s"'<>]*/gi, '[notte link]'],
  // API-key shapes: sk-…, smk_…, Bearer …
  [/\b(?:sk|smk|sess|pk|rk)[-_][A-Za-z0-9_*-]{12,}/g, '[key]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [key]'],
];

/** A scrubber for the given environment: its secret values (6 characters or more) and the patterns above. */
export function createRedactor(env: Record<string, string | undefined>): (text: string) => string {
  const values = Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && typeof value === 'string' && value.length >= 6)
    .map(([, value]) => value!)
    .sort((a, b) => b.length - a.length);
  return (text) => {
    let out = text;
    for (const value of values) out = out.split(value).join('[secret]');
    for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
    return out;
  };
}

/** Routes console.log, info, warn and error through the scrubber; returns a function that undoes it. */
export function redactConsole(env: Record<string, string | undefined>): () => void {
  const scrub = createRedactor(env);
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const name of ['log', 'info', 'warn', 'error'] as const) {
    const write = saved[name];
    console[name] = (...args: unknown[]) => write(scrub(format(...args)));
  }
  return () => Object.assign(console, saved);
}
