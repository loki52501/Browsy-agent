// Tries to create the loop detector with the project API key. The docs say detector writes need a
// signed-in user; this records what the API answers. Nothing is created if it refuses.
import { call, show } from './lib.ts';

const body = {
  project_id: 'from-key',
  name: 'browsy-explore repeated action',
  template: 'blank',
  prompt: 'Flag the trace if the agent ran the same browser action (same tool and same target) three or more times in a row and the page did not change (metadata effect is "none").',
  output_schema: [{ name: 'action', type: 'string' }, { name: 'repeats', type: 'string' }],
  sample_rate: 100,
  enable_rca: false,
  trigger_conditions: [{ field: 'environment', op: '=', value: 'explore' }],
};
show('create detector with API key', await call('POST', '/detectors', { json: body }));
show('label with API key (needs an existing label)', await call('POST', '/labels', { json: { trace_id: '0'.repeat(32), author_id: 'tg-user-fake-1001', value: 'user_corrected', idempotency_key: 'explore-1' } }));
