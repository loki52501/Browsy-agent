// Where a replay of the Cleartrip recipe spends its time: per step, and per browser call (observe,
// and each act by tool), with no model. Run: node explore/flight/timing.ts [from to]
process.loadEnvFile('.env');
import { notteBrowser } from '../../src/browser/notte.ts';
import type { BrowserSession, SessionId, ToolContext } from '../../src/contracts.ts';
import { openRecipeLibrary } from '../../src/recipes/library.ts';
import { describeStep } from '../../src/recipes/parse.ts';
import { createReplayer } from '../../src/recipes/replay.ts';
import { waitForLiveIdle } from '../../src/live.ts';
// Exploration runs keep off Notte while the live service has a request in flight.
await waitForLiveIdle();

const [recipe] = openRecipeLibrary({ file: 'explore/flight/out/recipes.jsonl' }).recipesFor('www.cleartrip.com');
if (!recipe) throw new Error('No Cleartrip recipe: run explore/flight/recipe.ts admit first.');
const inputs = process.argv[2] && process.argv[3] ? { from: process.argv[2], to: process.argv[3] } : recipe.test.inputs;

type Call = { step: number; what: string; ms: number };
const calls: Call[] = [];
let step = 1;
const timed = (inner: BrowserSession): BrowserSession => ({
  observe: async () => {
    const at = Date.now();
    try { return await inner.observe(); } finally { calls.push({ step, what: 'observe', ms: Date.now() - at }); }
  },
  act: async (action) => {
    const at = Date.now();
    try { return await inner.act(action); } finally { calls.push({ step, what: `act ${action.tool}`, ms: Date.now() - at }); }
  },
  close: () => inner.close(),
});

const session = await notteBrowser({ apiKey: process.env.NOTTE_API_KEY ?? '', proxies: false }).open();
try {
  const browser = timed(session);
  const ctx: ToolContext = { session: 'timing' as SessionId, path: '/timing', level: 'worker', signal: new AbortController().signal, browser };
  const steps: number[] = [];
  const started = Date.now();
  const result = await createReplayer({ onStep: (n, ms) => { steps[n] = ms; step = n + 1; } }).replay(recipe, inputs, ctx);
  const total = Date.now() - started;
  console.log(`${result.kind} in ${(total / 1000).toFixed(1)} s (${recipe.id}, ${JSON.stringify(inputs)})`);
  if (result.kind === 'error') console.log(result.message.split('\n')[0]);
  for (const [i, s] of recipe.steps.entries()) {
    const mine = calls.filter((c) => c.step === i + 1);
    const by = new Map<string, { n: number; ms: number }>();
    for (const c of mine) by.set(c.what, { n: (by.get(c.what)?.n ?? 0) + 1, ms: (by.get(c.what)?.ms ?? 0) + c.ms });
    console.log(`${String(i + 1).padStart(2)} ${((steps[i + 1] ?? 0) / 1000).toFixed(1).padStart(5)} s  ${describeStep(s).padEnd(52)} ${[...by].map(([w, v]) => `${w} ${v.n}x ${(v.ms / 1000).toFixed(1)}s`).join(', ')}`);
  }
  const sum = (what: string) => calls.filter((c) => c.what === what).reduce((a, c) => a + c.ms, 0);
  const whats = [...new Set(calls.map((c) => c.what))];
  console.log('\nby call:', whats.map((w) => `${w} ${calls.filter((c) => c.what === w).length}x ${(sum(w) / 1000).toFixed(1)}s (avg ${Math.round(sum(w) / calls.filter((c) => c.what === w).length)} ms)`).join(' | '));
  const inCalls = calls.reduce((a, c) => a + c.ms, 0);
  console.log(`in browser calls ${(inCalls / 1000).toFixed(1)} s, sleeping or our own work ${((total - inCalls) / 1000).toFixed(1)} s`);
} finally {
  await session.close();
}
