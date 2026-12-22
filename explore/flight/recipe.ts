// The hand-written Cleartrip recipe for option B: closes the login pop-up if it comes, and sets From
// and To by typing each city and taking the option that appears nearest under the box. It does not
// set the date or search; the agent does both by hand after it.
//
//   node explore/flight/recipe.ts try [from to]   one replay on Notte (the test's cities unless given), then prints the page it ends on
//   node explore/flight/recipe.ts admit    the recipe test (three fresh Notte browsers, all three must pass);
//                                          on a pass it is published, on, into explore/flight/out/recipes.jsonl
import { mkdirSync } from 'node:fs';
import { notteBrowser } from '../../src/browser/notte.ts';
import type { SessionId, ToolContext } from '../../src/contracts.ts';
import { safetyCheck } from '../../src/recipes/check.ts';
import { openRecipeLibrary } from '../../src/recipes/library.ts';
import { parseRecipeDraft } from '../../src/recipes/parse.ts';
import { createReplayer } from '../../src/recipes/replay.ts';
import { admit } from '../../src/recipes/test.ts';
import { waitForLiveIdle } from '../../src/live.ts';
// Exploration runs keep off Notte while the live service has a request in flight.
await waitForLiveIdle();

process.loadEnvFile('.env');
const OUT = 'explore/flight/out';
export const LIBRARY = `${OUT}/recipes.jsonl`;

const box = (name: string) => ({ role: 'textbox', name: { text: name } });
const city = (name: string, from: 'from' | 'to') => [
  { kind: 'click', target: box(name) },
  { kind: 'type', target: box(name), value: { input: from } },
  { kind: 'choose', target: box(name), value: { input: from } },
  { kind: 'wait_for' },
];

const parsed = parseRecipeDraft(
  {
    name: 'cleartrip_set_route',
    scope: { kind: 'site', host: 'www.cleartrip.com' },
    problem: 'The worker pressed Search Flights before the origin was set, then picked the origin from the list without typing it: 37 steps and $1.16 to reach the results.',
    description:
      'On www.cleartrip.com/flights: closes the login pop-up if it shows, then sets From and To, each by typing the city and taking the airport the list offers under the box. It does not set the date and does not search: after it, set the date by hand (the date button is named after a day, such as "Wed, Dec 23") and press Search Flights.',
    inputs: [
      { name: 'from', description: 'The city to fly from, as Cleartrip lists it, such as "Bengaluru".', required: true },
      { name: 'to', description: 'The city to fly to, as Cleartrip lists it, such as "New Delhi".', required: true },
    ],
    steps: [
      { kind: 'go_to', url: { text: 'https://www.cleartrip.com/flights' } },
      { kind: 'click', target: { role: 'button', name: { text: 'close (icon)' } }, optional: true },
      { kind: 'wait_for', target: box('Where from?') },
      ...city('Where from?', 'from'),
      ...city('Where to?', 'to'),
    ],
    test: { startUrl: 'https://www.cleartrip.com/flights', inputs: { from: 'Bengaluru', to: 'New Delhi' }, success: '/Bengaluru, IN[\\s\\S]*New Delhi, IN/' },
  },
  {},
);
if (!parsed.ok) throw new Error(parsed.message);
const draft = parsed.value;
const safe = safetyCheck(draft);
if (!safe.ok) throw new Error(safe.message);

const browser = notteBrowser({ apiKey: process.env.NOTTE_API_KEY ?? '', proxies: false });
if (process.argv[2] === 'try') {
  const session = await browser.open();
  try {
    const ctx: ToolContext = { session: 'recipe-try' as SessionId, path: '/try', level: 'worker', signal: new AbortController().signal, browser: session };
    const recipe = { ...draft, id: 'cleartrip_set_route@0', version: 0, score: { uses: 0, passed: 0 }, createdAt: Date.now() } as const;
    const started = Date.now();
    const inputs = process.argv[3] && process.argv[4] ? { from: process.argv[3], to: process.argv[4] } : draft.test.inputs;
    const result = await createReplayer().replay(recipe as never, inputs, ctx);
    console.log(`${result.kind} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    console.log((result.kind === 'ok' ? result.output : result.kind === 'error' ? result.message : '').slice(0, 2500));
    const page = await session.observe();
    console.log('\nboxes:', page.elements.filter((e) => /^where (from|to)/i.test(e.name)).map((e) => `${e.name} = ${e.value ?? ''}`));
  } finally {
    await session.close();
  }
} else if (process.argv[2] === 'admit') {
  mkdirSync(OUT, { recursive: true });
  const library = openRecipeLibrary({ file: LIBRARY });
  const started = Date.now();
  const admission = await admit(draft, { library, browser });
  console.log(`${admission.recipe.id}: ${admission.verdict} in ${((Date.now() - started) / 1000).toFixed(0)} s`);
  for (const run of admission.runs) console.log(`  ${run.passed ? 'pass' : 'FAIL'} ${run.detail.slice(0, 400)}`);
} else {
  console.log('Say try or admit.');
}
