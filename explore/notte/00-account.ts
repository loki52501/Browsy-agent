// Account state before any spend: usage, plan, running sessions, existing profiles/vaults/functions.
import { readFileSync } from 'node:fs';
import { api, print, shape, addSecret } from './lib.ts';

// .env defines NOTTE_API_KEY twice; Node keeps the last. Check whether the first one is valid too.
const firstKey = readFileSync(new URL('../../.env', import.meta.url), 'utf8').split(/\r?\n/).find((l) => l.startsWith('NOTTE_API_KEY='))!.slice(14).trim();
addSecret(firstKey);
const other = await api('GET', '/usage', undefined, { key: firstKey });
print('first .env key /usage status', { status: other.status, sameAsLoaded: firstKey === process.env.NOTTE_API_KEY });

for (const path of ['/usage', '/usage/logs', '/sessions', '/profiles', '/vaults', '/functions', '/personas', '/secrets', '/session-tag-limits', '/extensions', '/data/analytics']) {
  const r = await api('GET', path, undefined, { log: '00-account' });
  print(`${path} ${r.status} ${r.ms}ms`, r.body ?? r.text.slice(0, 400));
  if (r.body) print(`${path} shape`, shape(r.body));
}
