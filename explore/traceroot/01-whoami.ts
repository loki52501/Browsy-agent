// What does this key see: project, access level, and which read routes answer.
import { call, show } from './lib.ts';

show('whoami', await call('GET', '/whoami'));
show('projects (expect 403 for API key)', await call('GET', '/projects'));
show('traces', await call('GET', '/traces?limit=3'), 1500);
show('detectors', await call('GET', '/detectors?limit=20'));
show('findings', await call('GET', '/detectors/findings?limit=5'), 1500);
show('signals', await call('GET', '/signals?limit=5'), 1500);
show('sessions', await call('GET', '/sessions?limit=3'), 1500);
show('labels', await call('GET', '/labels?limit=5'), 1500);
show('loops', await call('GET', '/loops?limit=5'), 1500);
show('sql schema', await call('GET', '/sql/schema'), 6000);
