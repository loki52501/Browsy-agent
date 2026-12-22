// The Cleartrip run of trace imax-2026-12-22T00-59-18-892Z: the same request, model and settings
// (explore/imax/lib.ts defaults: openai:gpt-5.5 through ChatModel, contextTokens 200000, Notte with
// proxies off, RULES as notes, the checker on).
//
//   node explore/flight/crew.ts                          as the original run, no recipes
//   node explore/flight/crew.ts <recipes.jsonl>          workers on a site are offered use_recipe from that library
//   BROWSY_COMPUTER=on node explore/flight/crew.ts ...   workers also get a computer (save_page, run_script) on smol;
//                                                        the machine, a job's, is deleted after the run
import { createComputers, ownerKey, type Owner } from '../../src/computer/computers.ts';
import { sharedLease } from '../../src/computer/fileLease.ts';
import { smolClient } from '../../src/jobs/smol.ts';
import { openRecipeLibrary } from '../../src/recipes/library.ts';
import { RULES, runCrew, runId } from '../imax/lib.ts';
import { waitForLiveIdle } from '../../src/live.ts';
// Exploration runs keep off Notte while the live service has a request in flight.
await waitForLiveIdle();

const REQUEST = [
  'Find flights from Bengaluru (BLR) to Delhi (DEL) on Thursday 14 January 2027, one way, one adult, economy, leaving between 6 am and 12 noon. Use https://www.cleartrip.com .',
  'Tell me the three cheapest: airline, flight number, departure time, arrival time and price.',
  'Then choose the cheapest one and go forward only as far as the page that asks for traveller details. Do not type anything on that page. Say what that page asks for.',
  'Then say what could not be checked and why.',
].join('\n');

const file = process.argv[2];
const recipes = file ? openRecipeLibrary({ file, onBadLine: (line) => console.log(`Recipe not loaded: ${line}`) }) : undefined;
if (recipes) console.log(`recipes offered: ${recipes.versions().filter((r) => r.on).map((r) => r.id).join(', ') || 'none'}`);

const smol = smolClient({ apiKey: process.env.SMOLMACHINES_API_KEY ?? '' });
// A job's machine is deleted when the run ends (a user's is paused, which leaves a checkpoint behind).
const owner: Owner = { kind: 'job', job: `explore-flight-${Date.now()}` };
const computer = process.env.BROWSY_COMPUTER === 'on' ? { computers: createComputers({ smol, lease: sharedLease(), image: { type: 'smolmachine', reference: process.env.BROWSY_COMPUTER_IMAGE ?? '' } }), owner } : undefined;
let run;
try {
  run = await runCrew('Flight BLR to DEL', REQUEST, { notes: RULES, checked: true, ...(recipes ? { recipes } : {}), ...(computer ? { computer } : {}) });
} finally {
  // The run's machine is deleted, with its checkpoints, so the account holds nothing after it.
  for (const machine of computer ? await smol.list(`browsy-owner=${ownerKey(owner)}`) : []) {
    await smol.remove(machine.id).catch(() => undefined);
    const all = (await (await fetch('https://api.smolmachines.com/v1/checkpoints', { headers: { authorization: `Bearer ${process.env.SMOLMACHINES_API_KEY}` } })).json()) as { checkpoints?: { id: string; machineId?: string }[] };
    for (const cp of all.checkpoints ?? []) if (cp.machineId === machine.id) for (let n = 0; n < 20 && !(await smol.deleteCheckpoint(cp.id)); n++) await new Promise((r) => setTimeout(r, 2000));
  }
}
console.log(`${run.result.kind} after ${run.wallSeconds}s, ${run.agents.length} agents, trace ${runId}`);
console.log(JSON.stringify(run.summary));
for (const a of run.agents) console.log(`${a.path} [${a.role}] ${a.outcome}, ${a.steps} steps, $${a.costUsd.toFixed(2)}`);
console.log(run.result.kind === 'done' ? run.result.answer : JSON.stringify(run.result));
