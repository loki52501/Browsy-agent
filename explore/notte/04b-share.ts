// What a share token opens, then revoke it. Reads the token from the share list response only in memory.
import { api, print, save } from './lib.ts';
const sid = process.argv[2]!;
const list = await api('GET', `/sessions/${sid}/shares`);
const share = list.body.shares[0];
// The token is only returned at creation; probe the view endpoint with the session's own key to see the shape.
const view = await api('GET', `/session-shares/view`, undefined, { log: '04-viewer' });
print('view with api key', { status: view.status, body: view.body ?? view.text.slice(0, 300) });
const del = await api('DELETE', `/sessions/${sid}/shares/${share.id}`, undefined, { log: '04-viewer' });
print('revoke', { status: del.status, body: del.body ?? del.text.slice(0, 300) });
const after = await api('GET', `/sessions/${sid}/shares`);
print('after revoke', after.body);
save('04-share-revoke.json', { revoke: { status: del.status, body: del.body }, after: after.body });
