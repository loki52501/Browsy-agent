import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from '../src/config.ts';

const endpoints = [{ name: 'anthropic', kind: 'anthropic' as const }, { name: 'openai', kind: 'openai' as const }];
const env = { TELEGRAM_BOT_TOKEN: 'token-for-tests' };

test('BROWSY_WORKER_MODEL is read as endpoint:model like the other roles; unset, workers run on the lead model', () => {
  assert.equal(readConfig(env, endpoints).workerModel, undefined);
  assert.deepEqual(readConfig({ ...env, BROWSY_WORKER_MODEL: 'openai:house-model' }, endpoints).workerModel, { endpoint: 'openai', model: 'house-model' });
  assert.deepEqual(readConfig({ ...env, BROWSY_WORKER_MODEL: 'claude-sonnet-5-5' }, endpoints).workerModel, { endpoint: 'anthropic', model: 'claude-sonnet-5-5' });
});
