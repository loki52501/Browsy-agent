// Notte's own page API (observe / execute / scrape / act / check / screenshot) against the same pages as 02.
import { api, print, save, shape } from './lib.ts';

const s = await api('POST', '/sessions/start', { proxies: false, idle_timeout_minutes: 3, max_duration_minutes: 8, tags: { probe: 'browsy-explore' } }, { log: '03-page' });
const id = s.body.session_id;
const P = `/sessions/${id}/page`;
const t: Record<string, number[]> = {};
const time = async (name: string, method: string, path: string, body?: unknown) => {
  const r = await api(method, path, body, { log: '03-page' });
  (t[name] ??= []).push(r.ms);
  if (r.status !== 200) print(`${name} -> ${r.status}`, r.body ?? r.text.slice(0, 600));
  return r;
};
try {
  const goto = await time('execute goto', 'POST', `${P}/execute`, { type: 'goto', url: 'https://example.com' });
  save('03-execute-goto.json', goto.body);
  print('execute goto response shape', shape(goto.body));

  const obs = await time('observe', 'POST', `${P}/observe`, {});
  save('03-observe-example.json', obs.body);
  print('observe shape', shape(obs.body));
  print('observe chars', { total: obs.text.length, space: JSON.stringify(obs.body.space ?? {}).length, screenshot: JSON.stringify(obs.body.screenshot ?? {}).length });
  for (let i = 0; i < 2; i++) await time('observe', 'POST', `${P}/observe`, {});

  const ids = JSON.stringify(obs.body.space).match(/"id":\s*"([A-Z]\d+)"/g);
  print('element ids seen', ids);
  const click = await time('execute click id', 'POST', `${P}/execute`, { type: 'click', id: 'L1' });
  save('03-execute-click.json', click.body);
  print('click result', { success: click.body?.success, message: click.body?.message, exception: click.body?.exception, url: click.body?.data });

  await time('execute goto', 'POST', `${P}/execute`, { type: 'goto', url: 'https://example.com' });
  const clickSel = await time('execute click selector', 'POST', `${P}/execute`, { type: 'click', selector: 'a' });
  print('click by selector', { success: clickSel.body?.success, message: clickSel.body?.message });

  const bad = await time('execute click stale id', 'POST', `${P}/execute`, { type: 'click', id: 'B99' });
  save('03-execute-bad-id.json', { status: bad.status, body: bad.body });
  print('stale id', { status: bad.status, success: bad.body?.success, message: bad.body?.message, exception: bad.body?.exception, detail: bad.body?.exception_detail });

  const js = await time('execute evaluate_js', 'POST', `${P}/execute`, { type: 'evaluate_js', code: 'document.title' });
  print('evaluate_js', { success: js.body?.success, message: js.body?.message, data: js.body?.data });
  save('03-execute-js.json', js.body);

  await time('execute goto', 'POST', `${P}/execute`, { type: 'goto', url: 'https://the-internet.herokuapp.com/login' });
  const obs2 = await time('observe', 'POST', `${P}/observe`, {});
  save('03-observe-login.json', obs2.body);
  print('login observe chars', { total: obs2.text.length, space: JSON.stringify(obs2.body.space ?? {}).length });

  const scrape = await time('scrape markdown', 'POST', `${P}/scrape`, {});
  save('03-scrape.json', scrape.body);
  print('scrape shape', shape(scrape.body));

  const shot = await time('screenshot', 'POST', `${P}/screenshot`, {});
  print('screenshot', { status: shot.status, shape: shape(shot.body), chars: shot.text.length });

  const act = await time('act (LLM)', 'POST', `${P}/act`, { instruction: 'type {{user}} into the username field', variables: { user: 'tomsmith' } });
  save('03-act.json', act.body);
  print('act', act.body);

  const check = await time('check (LLM)', 'POST', `${P}/check`, { question: 'Is the username field filled with tomsmith?' });
  save('03-check.json', check.body);
  print('check', check.body);

  const steps = await api('GET', `/sessions/${id}/steps`, undefined, { log: '03-page' });
  save('03-steps.json', steps.body);
  print('steps shape', shape(steps.body));
  const code = await api('GET', `/sessions/${id}/workflow/code`, undefined, { log: '03-page' });
  print('workflow code', { status: code.status, body: code.body ?? code.text.slice(0, 1500) });
  save('03-workflow-code.json', code.body ?? code.text);
} finally {
  const stop = await api('DELETE', `/sessions/${id}/stop`, undefined, { log: '03-page' });
  print('stop', { status: stop.status, steps: stop.body?.steps?.length, req: stop.body?.network_request_bytes, res: stop.body?.network_response_bytes });
  save('03-stop.json', stop.body);
  print('timings ms', t);
  save('03-timings.json', t);
}
