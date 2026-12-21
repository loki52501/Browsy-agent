// The Outcome checker: after the agent answers, a check against a rubric that sees only the request, the
// answer and the page read fresh, and sends its feedback back for another try.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowsyAgent } from '../src/agent/agent.ts';
import { createOutcome } from '../src/agent/outcome.ts';
import type { FinishedTurn, Outcome, Session, SessionEvent, Verdict } from '../src/contracts.ts';
import { call, fakeBrowser, gate, say, scripted, spec, tool, userTexts } from './agentKit.ts';

const collect = async (session: Session): Promise<SessionEvent[]> => {
  const events: SessionEvent[] = [];
  for await (const event of session.events()) events.push(event);
  return events;
};
const revise = (feedback: string): Verdict => ({ verdict: 'needs_revision', feedback });
const pass: Verdict = { verdict: 'pass', feedback: '' };

/** A checker that gives `verdicts` in order and remembers what it was shown. */
function scriptedOutcome(verdicts: Verdict[], maxTries = 3): Outcome & { seen: FinishedTurn[] } {
  const seen: FinishedTurn[] = [];
  return { rubric: 'Names the row.', maxTries, seen, evaluate: async (turn) => (seen.push(turn), verdicts[seen.length - 1] ?? pass) };
}

test('needs_revision sends the feedback back as a user message, and the agent answers again until the checker passes', async () => {
  const browser = fakeBrowser();
  const click = tool('click', undefined, { family: 'browser' });
  const model = scripted([
    () => call('click'),
    () => {
      // The page moves on after the agent's last look: only a fresh read shows it.
      browser.state.page = { url: 'https://shop.test/seats', title: 'Seats', text: 'Row K: 4 free' };
      return say('A row is free.');
    },
    () => say('Row K has 4 free seats.'),
  ]);
  const outcome = scriptedOutcome([revise('Say which row.'), pass]);
  const session = new BrowsyAgent(spec({ model, tools: [click] })).start('Find a free row', { browser: browser.provider });
  session.setOutcome(outcome);

  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Row K has 4 free seats.' });
  assert.deepEqual(userTexts(model.requests[2]!), ['Find a free row', '[Checker] Say which row.']);
  assert.deepEqual(outcome.seen.map((turn) => [turn.request, turn.answer, turn.page?.text]), [
    ['Find a free row', 'A row is free.', 'Row K: 4 free'],
    ['Find a free row', 'Row K has 4 free seats.', 'Row K: 4 free'],
  ]);
  assert.deepEqual(Object.keys(outcome.seen[0]!).sort(), ['answer', 'page', 'request'], 'the checker is shown nothing of how the agent got there');
  const events = await collect(session);
  assert.deepEqual(events.flatMap((e) => (e.type === 'verdict' ? [[e.verdict.verdict, e.try]] : [])), [['needs_revision', 1], ['pass', 2]]);
  assert.equal(session.turns().length, 1, 'a revision is part of the same turn');
});

test('the checker reads at most maxTries answers: after that the last answer goes out with a warning', async () => {
  const model = scripted([() => say('first'), () => say('second'), () => say('third')]);
  const outcome = scriptedOutcome([revise('no'), revise('still no'), revise('never')], 2);
  const session = new BrowsyAgent(spec({ model })).start('Try');
  session.setOutcome(outcome);

  assert.deepEqual(await session.result(), { kind: 'done', answer: 'second' });
  assert.deepEqual([outcome.seen.length, model.requests.length], [2, 2]);
  assert.equal(outcome.seen[0]?.page, undefined, 'no browser, no page');
  const warnings = (await collect(session)).flatMap((e) => (e.type === 'warning' ? [e.note] : []));
  assert.deepEqual(warnings, ['The checker still asked for changes after 2 tries: still no']);

  const once = scriptedOutcome([revise('no')], 1);
  const single = new BrowsyAgent(spec({ model: scripted([() => say('only')]) })).start('Try');
  single.setOutcome(once);
  assert.deepEqual(await single.result(), { kind: 'done', answer: 'only' });
  assert.equal(once.seen.length, 1);
});

test('a message that arrives while the checker reads is handled before the turn ends, and the new answer is checked too', async () => {
  const checking = gate();
  const release = gate();
  const answers: string[] = [];
  const model = scripted([() => say('All kettles.'), () => say('Blue kettles.')]);
  const session = new BrowsyAgent(spec({ model })).start('Find kettles');
  session.setOutcome({
    rubric: 'x',
    maxTries: 3,
    async evaluate(turn) {
      answers.push(turn.answer);
      checking.open();
      await release.promise;
      return pass;
    },
  });

  await checking.promise;
  session.send('Only blue ones');
  release.open();

  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Blue kettles.' });
  assert.deepEqual(userTexts(model.requests[1]!), ['Find kettles', 'Only blue ones']);
  assert.deepEqual(answers, ['All kettles.', 'Blue kettles.']);
});

test('a session without an outcome answers unchecked, and a checker that breaks lets the answer out with a warning', async () => {
  const plain = new BrowsyAgent(spec({ model: scripted([() => say('plain')]) })).start('Try');
  assert.deepEqual(await plain.result(), { kind: 'done', answer: 'plain' });

  const session = new BrowsyAgent(spec({ model: scripted([() => say('unchecked')]) })).start('Try');
  session.setOutcome({ rubric: 'x', maxTries: 3, evaluate: () => Promise.reject(new Error('checker offline')) });
  assert.deepEqual(await session.result(), { kind: 'done', answer: 'unchecked' });
  const warnings = (await collect(session)).flatMap((e) => (e.type === 'warning' ? [e.note] : []));
  assert.deepEqual(warnings, ['The checker failed (checker offline), so the answer goes out unchecked.']);
});

test('createOutcome asks its own model with the rubric, the request, the answer and the page, and reads the verdict from the reply', async () => {
  const checker = scripted([() => say('{"verdict":"needs_revision","feedback":"No row named."}'), () => say('Fine by me.\n{"verdict": "pass", "feedback": "Names row K."}'), () => say('I cannot tell.')]);
  const outcome = createOutcome({ rubric: 'The answer names a row.', model: checker, maxTries: 4 });
  assert.deepEqual([outcome.rubric, outcome.maxTries], ['The answer names a row.', 4]);

  const page = { url: 'https://shop.test/seats', title: 'Seats', text: 'Row K: 4 free', elements: [{ ref: 'e1', role: 'textbox', name: 'Seats', value: '2' }], fp: 'f', tabCount: 1, scrollY: 0 };
  assert.deepEqual(await outcome.evaluate({ request: 'Find a free row', answer: 'A row is free.', page }), { verdict: 'needs_revision', feedback: 'No row named.' });
  assert.deepEqual(await outcome.evaluate({ request: 'Find a free row', answer: 'Row K.' }), { verdict: 'pass', feedback: 'Names row K.' });
  await assert.rejects(outcome.evaluate({ request: 'r', answer: 'a' }), /no verdict/);

  const [first, second] = checker.requests;
  assert.match(first!.instructions, /The answer names a row\./);
  assert.deepEqual(first!.tools, []);
  assert.equal(first!.items.length, 1);
  const shown = userTexts(first!)[0]!;
  for (const part of ['Find a free row', 'A row is free.', 'https://shop.test/seats', 'Row K: 4 free', 'textbox "Seats" = "2"']) assert.ok(shown.includes(part), `the checker is shown "${part}"`);
  assert.ok(!userTexts(second!)[0]!.includes('The page now'), 'without a page there is no page section');

  for (const maxTries of [0, 11, 2.5]) assert.throws(() => createOutcome({ rubric: 'x', model: checker, maxTries }), RangeError);
  assert.equal(createOutcome({ rubric: 'x', model: checker }).maxTries, 3);
});

test('an agent checked by createOutcome revises its answer from the checker model\'s feedback', async () => {
  const checker = scripted([() => say('{"verdict":"needs_revision","feedback":"Give the time."}'), () => say('{"verdict":"pass","feedback":"ok"}')]);
  const model = scripted([() => say('Dune is on tonight.'), () => say('Dune is on at 7pm.')]);
  const session = new BrowsyAgent(spec({ model })).start('When is Dune?');
  session.setOutcome(createOutcome({ rubric: 'Gives a time.', model: checker }));

  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Dune is on at 7pm.' });
  assert.equal(userTexts(model.requests[1]!).at(-1), '[Checker] Give the time.');
  assert.ok(userTexts(checker.requests[1]!)[0]!.includes('Dune is on at 7pm.'));
});
