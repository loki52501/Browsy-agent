import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFileLease } from '../src/computer/fileLease.ts';
import { LeaseBusy } from '../src/computer/lease.ts';

const dirOf = (t: import('node:test').TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-lease-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('one holder at a time; a live task that waits is seen by the holder, and gets the lease when it lets go', async (t) => {
  const dir = dirOf(t);
  const job = createFileLease(dir);
  const service = createFileLease(dir);
  const release = await job.acquire('background');
  assert.equal(job.liveWaiting(), false);
  const live = service.acquire('live', { waitMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(job.liveWaiting(), true, 'the background holder sees the live task waiting');
  await assert.rejects(job.acquire('background', { waitMs: 300 }), LeaseBusy, 'background work does not jump ahead of a waiting live task');
  release();
  (await live)();
  assert.equal(job.liveWaiting(), false);
  assert.equal(service.held(), false);
});

test('a live task waits at most its wait, and a lock left by a dead process is taken over', async (t) => {
  const dir = dirOf(t);
  const lease = createFileLease(dir);
  const held = await lease.acquire('background');
  await assert.rejects(createFileLease(dir).acquire('live', { waitMs: 300 }), /not free within 0 s/);
  held();
  writeFileSync(join(dir, 'machine.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, priority: 'background', at: 0 }));
  writeFileSync(join(dir, `live-${2 ** 22 + 12345}-1.want`), '');
  assert.equal(lease.liveWaiting(), false, 'the marker of a dead process does not count');
  (await lease.acquire('background', { waitMs: 1000 }))();
});

test('across processes: a job in another process that holds the lease gives way to a live task here', { timeout: 30_000 }, async (t) => {
  const dir = dirOf(t);
  // Without the test runner's marker, or the child would run as a test file of this run.
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  // The other process: takes the lease as background work, and lets go when a live task waits, as a tool job does.
  const child = spawn(process.execPath, [
    '--input-type=module',
    '-e',
    `import { createFileLease } from ${JSON.stringify(new URL('../src/computer/fileLease.ts', import.meta.url).href)};
     const lease = createFileLease(${JSON.stringify(dir)});
     const release = await lease.acquire('background');
     console.log('held');
     while (!lease.liveWaiting()) await new Promise((r) => setTimeout(r, 50));
     release();
     console.log('gave way');`,
  ], { env: childEnv });
  const said: string[] = [];
  child.stdout.on('data', (chunk) => said.push(...String(chunk).trim().split('\n')));
  child.stderr.on('data', (chunk) => said.push(`stderr: ${String(chunk).slice(0, 300)}`));
  const exited = new Promise((resolve) => child.on('exit', resolve));
  t.after(() => child.kill());
  while (!said.includes('held')) {
    if (said.some((line) => line.startsWith('stderr'))) assert.fail(said.join('\n'));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const started = Date.now();
  const release = await createFileLease(dir).acquire('live', { waitMs: 5000 });
  assert.ok(Date.now() - started < 5000);
  release();
  await exited;
  assert.deepEqual(said, ['held', 'gave way']);
});
