import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ComputerUnavailable, createComputers, ownerKey, type Owner } from '../src/computer/computers.ts';
import { createLease, LeaseBusy } from '../src/computer/lease.ts';
import { fakeSmol } from './smolFake.ts';

const IMAGE = { type: 'smolmachine' as const, reference: 'registry.smolmachines.com/tenants/t/browsy-computer:latest' };
const ann: Owner = { kind: 'user', user: 'tg-1001' };
const bob: Owner = { kind: 'user', user: 'tg-2002' };
const job: Owner = { kind: 'job', job: 'job-7' };

test('a computer is made with no keys, its network blocked, labelled for its owner, pausing when idle', async () => {
  const fake = fakeSmol();
  const computers = createComputers({ smol: fake.smol, lease: createLease(), image: IMAGE });
  const computer = await computers.for(ann);
  const [spec] = fake.specs;
  assert.deepEqual(spec?.network, { mode: 'blocked' });
  assert.equal(spec?.credentials, undefined, 'no credential is bound to the machine');
  assert.equal(spec?.env, undefined, 'no environment is passed in');
  assert.deepEqual(spec?.labels, { browsy: 'computer', 'browsy-owner': ownerKey(ann) });
  assert.doesNotMatch(JSON.stringify(spec), /tg-1001/, 'the user id itself is not written on the machine');
  assert.deepEqual([spec?.idleAction, spec?.autoStopSeconds], ['pause', 300]);
  assert.equal(computer.folder('s-1/worker'), '/work/s-1_worker');

  const other = fakeSmol();
  await createComputers({ smol: other.smol, lease: createLease(), image: IMAGE, hostsFor: () => ['pypi.org'] }).for(ann);
  assert.deepEqual(other.specs[0]?.network, { mode: 'allowCidrs', hosts: ['pypi.org'] }, 'only the hosts the owner names');
});

test('two users never share a machine; one machine runs at a time and a live task waits at most 5 s', async () => {
  const fake = fakeSmol();
  const computers = createComputers({ smol: fake.smol, lease: createLease(), image: IMAGE });
  const a = await computers.for(ann);
  const started = Date.now();
  await assert.rejects(computers.for(bob, { waitMs: 200 }), (error: Error) => error instanceof ComputerUnavailable && /not free within .* Another task is using it/.test(error.message));
  assert.ok(Date.now() - started < 1000);
  await computers.release(ann);
  assert.equal(fake.machines.get(a.machineId)?.state, 'paused', "a user's machine is paused when the work ends");
  const b = await computers.for(bob);
  assert.notEqual(b.machineId, a.machineId);
  assert.notEqual(fake.machines.get(b.machineId)?.labels?.['browsy-owner'], fake.machines.get(a.machineId)?.labels?.['browsy-owner']);
});

test("a user's paused machine is resumed next time, with its files; a session's folder goes when the request ends", async () => {
  const fake = fakeSmol();
  const computers = createComputers({ smol: fake.smol, lease: createLease(), image: IMAGE });
  const first = await computers.for(ann);
  await first.putFile('/home/notes.txt', 'kept');
  await first.run('s-1', { language: 'sh', script: 'echo hi' });
  await computers.endSession(ann, 's-1');
  assert.ok(fake.execs.some((e) => e.command.join(' ') === 'rm -rf /work/s-1'));
  await computers.release(ann);
  const again = await computers.for(ann);
  assert.equal(again.machineId, first.machineId);
  assert.equal(fake.specs.length, 1, 'no second machine');
  assert.ok(fake.calls.includes(`resume ${first.machineId}`));
  assert.equal(await again.getFile('/home/notes.txt'), 'kept');
});

test("a job's machine is deleted when the job ends", async () => {
  const fake = fakeSmol();
  const computers = createComputers({ smol: fake.smol, lease: createLease(), image: IMAGE });
  const computer = await computers.for(job, { priority: 'background' });
  await computers.release(job);
  assert.equal(fake.machines.has(computer.machineId), false);
});

test('a script runs in the session folder with a 60 s check for a hung script, and an idle-paused machine is resumed', async () => {
  const fake = fakeSmol();
  const computers = createComputers({ smol: fake.smol, lease: createLease(), image: IMAGE });
  const computer = await computers.for(ann);
  await computer.run('s-1', { language: 'python', script: 'print(1)' });
  const run = fake.execs.at(-1)!;
  assert.deepEqual(run.command, ['timeout', '60', 'python3', '/work/s-1/.scripts/1.py']);
  assert.equal(run.cwd, '/work/s-1');
  fake.idlePause(computer.machineId);
  await computer.run('s-1', { language: 'sh', script: 'true', timeoutSeconds: 5 });
  assert.ok(fake.calls.includes(`resume ${computer.machineId}`));
  assert.deepEqual(fake.execs.at(-1)!.command.slice(0, 2), ['timeout', '5']);
});

test('smol out of reach is a ComputerUnavailable, and the lease is free again after', async () => {
  const fake = fakeSmol();
  const lease = createLease();
  const computers = createComputers({ smol: fake.smol, lease, image: IMAGE });
  fake.down(true);
  await assert.rejects(computers.for(ann), (error: Error) => error instanceof ComputerUnavailable && /smol could not be reached/.test(error.message));
  assert.equal(lease.held(), false);
  fake.down(false);
  await computers.for(ann);
});

test('the lease: a live task goes before background work that waited longer', async () => {
  const lease = createLease();
  const order: string[] = [];
  const release = await lease.acquire('live');
  const background = lease.acquire('background').then((free) => {
    order.push('background');
    free();
  });
  const live = lease.acquire('live').then((free) => {
    order.push('live');
    free();
  });
  release();
  await Promise.all([background, live]);
  assert.deepEqual(order, ['live', 'background']);
  await assert.rejects(
    (async () => {
      const held = await lease.acquire('live');
      try {
        await lease.acquire('live', { waitMs: 50 });
      } finally {
        held();
      }
    })(),
    LeaseBusy,
  );
  assert.equal(lease.held(), false);
});

test('at startup, machines left by a crash are paused or deleted', async () => {
  const fake = fakeSmol();
  const computers = createComputers({ smol: fake.smol, lease: createLease(), image: IMAGE });
  const user = await computers.for(ann);
  fake.machines.get(user.machineId)!.state = 'started';
  const fresh = createComputers({ smol: fake.smol, lease: createLease(), image: IMAGE });
  await fresh.tidy();
  assert.equal(fake.machines.get(user.machineId)?.state, 'paused');
});
