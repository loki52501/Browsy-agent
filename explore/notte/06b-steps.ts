// Where does the test password appear in a vault session's steps? (Probe 06 put it in its own evaluate_js code.)
import { api, print } from './lib.ts';
const PASS = 'SuperSecretPassword!';
const r = await api('GET', `/sessions/${process.argv[2]}/steps`);
const hits = (r.body?.steps ?? []).map((s: any, i: number) => {
  const t = JSON.stringify(s);
  return { i, type: s.type, action: s.value?.action?.type, hasPass: t.includes(PASS), fillValue: s.value?.action?.type === 'fill' || s.value?.action?.type === 'form_fill' ? JSON.stringify(s.value.action.value).split(PASS).join('<REAL>') : undefined, message: (s.value?.message ?? '').split(PASS).join('<REAL>').slice(0, 120) };
});
print('steps', hits);
