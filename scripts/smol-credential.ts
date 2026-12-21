// Stores, lists and deletes smol credentials. A machine bound to a credential sees only a placeholder in
// its variable; smol swaps the real value in on requests to the credential's hosts (docs/explore/smol.md §6).
// The value is read from the terminal with echo off, sent once in the PUT body, and never printed or logged.
//
//   node scripts/smol-credential.ts <name> --env <VAR> --host <host> [--host <host> ...]
//   node scripts/smol-credential.ts --list
//   node scripts/smol-credential.ts --delete <name>
//
// Reads SMOLMACHINES_API_KEY and SMOLMACHINES_BASE_URL from .env. The name shows up inside the guest's
// placeholder, so it must not hold anything secret.
import { parseArgs } from 'node:util';

process.loadEnvFile(new URL('../.env', import.meta.url));
const KEY = process.env.SMOLMACHINES_API_KEY;
const BASE = (process.env.SMOLMACHINES_BASE_URL ?? 'https://api.smolmachines.com').replace(/\/$/, '');
if (!KEY) fail('SMOLMACHINES_API_KEY is not set in .env');

type Credential = { name: string; hosts: string[]; createdAt: string; updatedAt: string };

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    list: { type: 'boolean' },
    delete: { type: 'string' },
    env: { type: 'string' },
    host: { type: 'string', multiple: true },
  },
});

if (values.list) {
  const list = (await call('GET', '/v1/credentials')) as Credential[];
  if (!list.length) console.log('no credentials');
  for (const c of list) print(c);
} else if (values.delete) {
  await call('DELETE', `/v1/credentials/${encodeURIComponent(checkName(values.delete))}`);
  console.log(`deleted ${values.delete}`);
} else {
  const name = checkName(positionals[0]);
  const hosts = values.host ?? [];
  if (!values.env || !hosts.length) fail('usage: smol-credential.ts <name> --env <VAR> --host <host> [--host ...]');
  const value = await askHidden(`value for ${name}: `);
  if (!value) fail('empty value, nothing stored');
  print((await call('PUT', `/v1/credentials/${encodeURIComponent(name)}`, { envVar: values.env, hosts, value }, value)) as Credential);
}

function print(c: Credential): void {
  console.log(`${c.name}  hosts=${c.hosts.join(',')}  created=${c.createdAt}  updated=${c.updatedAt}`);
}

function checkName(name: string | undefined): string {
  if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) fail('give a credential name of letters, digits, - or _');
  return name;
}

// An error reply is shown as its status and message, with the value cut out in case the server echoed it.
async function call(method: string, path: string, json?: unknown, secret?: string): Promise<unknown> {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${KEY}`, ...(json ? { 'content-type': 'application/json' } : {}) },
    body: json ? JSON.stringify(json) : undefined,
  });
  const text = await r.text();
  if (!r.ok) fail(`${method} ${path} -> ${r.status} ${secret ? text.split(secret).join('***') : text}`.slice(0, 500));
  return text ? JSON.parse(text) : null;
}

// Raw mode keeps the terminal from echoing; nothing typed is written back.
function askHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) fail('run this in a terminal: the value is typed with echo off');
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  return new Promise((resolve) => {
    let value = '';
    const done = (): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\n');
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk.replace(/\x1b\[20[01]~/g, '')) {
        if (ch === '\r' || ch === '\n') return done(), resolve(value);
        if (ch === '\u0003') return done(), fail('cancelled');
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
