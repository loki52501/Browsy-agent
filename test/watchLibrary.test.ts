import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { ToolLibrary, ToolScope, ToolVersionId } from '../src/contracts.ts';
import { openToolLibrary } from '../src/watch/library.ts';

const dir = mkdtempSync(join(tmpdir(), 'browsy-library-'));
after(() => rmSync(dir, { recursive: true, force: true }));

type Draft = Parameters<ToolLibrary['publish']>[0];
const SITE: ToolScope = { kind: 'site', host: 'films.test' };
const draft = (over: Partial<Draft> = {}): Draft => ({
  name: 'pick_seats',
  scope: SITE,
  description: 'Picks seats for a showing.',
  inputs: { type: 'object', properties: { count: { type: 'number' } } },
  code: 'export default { async run() { return { kind: "ok", output: "v1" }; } };',
  test: { startUrl: 'http://films.test/', inputs: { count: 2 }, success: 'Seats' },
  status: 'trial',
  on: true,
  from: { trace: 'task-1' },
  ...over,
});
const names = async (library: ToolLibrary, site: string, siteKind?: string) => (await library.forSite(site, siteKind)).tools.map((t) => t.id as string).sort();

test('a change to a tool is a new version, and the earlier version stays exactly as it was published', async () => {
  const library = openToolLibrary({ now: () => 1000 });
  const v1 = await library.publish(draft());
  assert.deepEqual({ id: v1.id, version: v1.version, score: v1.score, createdAt: v1.createdAt }, { id: 'pick_seats@1', version: 1, score: { uses: 0, passed: 0 }, createdAt: 1000 });

  const v2 = await library.publish(draft({ code: 'export default { async run() { return { kind: "ok", output: "v2" }; } };', description: 'Picks seats, row first.' }));
  assert.equal(v2.id, 'pick_seats@2');
  assert.equal(v2.version, 2);
  assert.deepEqual(library.get(v1.id), v1, 'publishing v2 changed nothing of v1');
  assert.deepEqual(library.versions('pick_seats').map((v) => v.version), [1, 2]);

  // What a caller holds is a copy: changing it changes nothing in the library.
  v1.code = 'tampered';
  (v1.inputs as Record<string, unknown>).type = 'tampered';
  assert.match(library.get(v1.id)!.code, /v1/);
  assert.equal(library.get(v1.id)!.inputs.type, 'object');

  const other = await library.publish(draft({ name: 'find_showings' }));
  assert.equal(other.id, 'find_showings@1', 'version numbers are per tool');
  await assert.rejects(library.publish(draft({ name: 'Pick Seats!' })), /not a tool name/);
});

test('forSite gives the newest version that is on and not retired, by scope, with the site\'s notes', async () => {
  const library = openToolLibrary();
  const v1 = await library.publish(draft());
  const v2 = await library.publish(draft());
  const everywhere = await library.publish(draft({ name: 'close_popup', scope: { kind: 'everywhere' } }));
  const flights = await library.publish(draft({ name: 'pick_dates', scope: { kind: 'kind', siteKind: 'flights' } }));
  await library.addNote({ site: 'films.test', text: 'The seat map loads after two seconds.', at: 5 });
  await library.addNote({ site: 'shop.test', text: 'Prices are per pair.', at: 6 });

  assert.deepEqual(await names(library, 'films.test'), [everywhere.id, v2.id]);
  assert.deepEqual(await names(library, 'www.Films.test'), [everywhere.id, v2.id], 'www and case do not make another site');
  assert.deepEqual(await names(library, 'shop.test'), [everywhere.id]);
  assert.deepEqual(await names(library, 'air.test', 'flights'), [everywhere.id, flights.id]);
  assert.deepEqual((await library.forSite('films.test')).notes, [{ site: 'films.test', text: 'The seat map loads after two seconds.', at: 5 }]);

  // The off switch of one version: the agent falls back to the version before it.
  await library.setOn({ id: v2.id }, false);
  assert.deepEqual(await names(library, 'films.test'), [everywhere.id, v1.id]);
  assert.equal(library.get(v2.id)!.on, false);
  await library.setOn({ id: v2.id }, true);
  assert.deepEqual(await names(library, 'films.test'), [everywhere.id, v2.id]);

  // The switch for all: no learned tool anywhere, notes still given; back on, each tool is as it was.
  await library.setOn({ id: v1.id }, false);
  await library.setOn('all', false);
  assert.equal(library.allOn(), false);
  assert.deepEqual(await names(library, 'films.test'), []);
  assert.deepEqual(await names(library, 'air.test', 'flights'), []);
  assert.equal((await library.forSite('films.test')).notes.length, 1);
  await library.setOn('all', true);
  assert.deepEqual(await names(library, 'films.test'), [everywhere.id, v2.id]);
  assert.equal(library.get(v1.id)!.on, false, 'the switch for all does not touch a tool\'s own switch');
});

test('status moves between draft, trial and trusted; retired is final and takes the tool from agents', async () => {
  const library = openToolLibrary();
  const v1 = await library.publish(draft({ status: 'draft' }));
  const v2 = await library.publish(draft({ status: 'draft' }));
  await library.setStatus(v1.id, 'trial');
  await library.setStatus(v1.id, 'trusted');
  assert.equal(library.get(v1.id)!.status, 'trusted');
  await library.setStatus(v1.id, 'trial');
  assert.equal(library.get(v1.id)!.status, 'trial');

  await library.setStatus(v2.id, 'retired');
  assert.deepEqual(await names(library, 'films.test'), [v1.id], 'a retired version is not given out, even though it is on');
  await assert.rejects(library.setStatus(v2.id, 'trial'), /retired/);
  assert.equal(library.get(v2.id)!.status, 'retired');

  await library.retire('pick_seats');
  assert.deepEqual(library.versions('pick_seats').map((v) => v.status), ['retired', 'retired']);
  assert.deepEqual(await names(library, 'films.test'), []);
  await assert.rejects(library.setStatus('nothing@1' as ToolVersionId, 'trial'), /no version/);
});

test('score counts real uses and how many passed, per version', async () => {
  const library = openToolLibrary();
  const v1 = await library.publish(draft());
  const v2 = await library.publish(draft());
  await library.record(v1.id, true);
  await library.record(v1.id, false);
  await library.record(v1.id, true);
  assert.deepEqual(library.get(v1.id)!.score, { uses: 3, passed: 2 });
  assert.deepEqual(library.get(v2.id)!.score, { uses: 0, passed: 0 });
  assert.deepEqual((await library.forSite('films.test')).tools.map((t) => t.score), [{ uses: 0, passed: 0 }]);
  await assert.rejects(library.record('nothing@1' as ToolVersionId, true), /no version/);
});

test('the library on a file comes back as it was: versions, status, score, switches and notes', async () => {
  const file = join(dir, 'tools', 'library.jsonl');
  const first = openToolLibrary({ file });
  const v1 = await first.publish(draft({ status: 'draft', on: false }));
  const v2 = await first.publish(draft());
  await first.setStatus(v1.id, 'trusted');
  await first.setOn({ id: v1.id }, true);
  await first.record(v2.id, true);
  await first.setOn({ id: v2.id }, false);
  await first.setOn('all', false);
  await first.addNote({ site: 'films.test', text: 'Use the list view.', at: 9 });

  const second = openToolLibrary({ file });
  assert.deepEqual(second.versions(), first.versions());
  assert.equal(second.get(v1.id)!.status, 'trusted');
  assert.deepEqual(second.get(v2.id)!.score, { uses: 1, passed: 1 });
  assert.equal(second.allOn(), false);
  await second.setOn('all', true);
  assert.deepEqual(await names(second, 'films.test'), [v1.id]);
  assert.equal((await second.forSite('films.test')).notes[0]!.text, 'Use the list view.');
  assert.equal((await second.publish(draft())).id, 'pick_seats@3', 'numbering goes on after a restart');
});
