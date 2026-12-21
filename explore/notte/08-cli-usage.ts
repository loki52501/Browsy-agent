// Quotas as the notte CLI reports them (key passed by environment only, output masked).
import { execFileSync } from 'node:child_process';
import { KEY, maskString, save } from './lib.ts';
const run = (args: string[]) => {
  try {
    return execFileSync('notte', args, { env: { ...process.env, NOTTE_API_KEY: KEY }, encoding: 'utf8', timeout: 60000 });
  } catch (e: any) {
    return `ERR ${e.status}: ${String(e.stdout ?? '')}${String(e.stderr ?? '')}`;
  }
};
const outs: Record<string, string> = {};
for (const a of [['usage', '-o', 'json'], ['usage']]) outs[a.join(' ')] = maskString(run(a)).slice(0, 4000);
save('08-cli-usage.json', outs);
for (const [k, v] of Object.entries(outs)) console.log(`== notte ${k}\n${v}`);
