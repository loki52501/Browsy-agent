// Profiles (persist a login across sessions) and vaults (placeholder fill), with the-internet.herokuapp.com's
// published test login. Everything created here is deleted at the end; ids are printed either way.
import { connectCdp } from '../../src/browser/cdp.ts';
import { addSecret, api, print, save, shape, sleep } from './lib.ts';

const SITE = 'https://the-internet.herokuapp.com';
const TEST_USER = 'tomsmith';
const TEST_PASS = 'SuperSecretPassword!'; // published on the site's own login page
addSecret(TEST_PASS);
const made: { profile?: string; vault?: string; sessions: string[] } = { sessions: [] };
const log = '05-profile-vault';
const out: any = {};

const start = async (body: any) => {
  const r = await api('POST', '/sessions/start', { proxies: false, idle_timeout_minutes: 3, max_duration_minutes: 6, tags: { probe: 'browsy-explore' }, ...body }, { log });
  if (r.body?.session_id) made.sessions.push(r.body.session_id);
  return r;
};
const exec = (sid: string, action: any) => api('POST', `/sessions/${sid}/page/execute`, action, { log });
const pageState = async (sid: string) => {
  const r = await exec(sid, { type: 'evaluate_js', code: `JSON.stringify({url: location.href, user: document.querySelector('#username')?.value ?? null, passLen: document.querySelector('#password')?.value?.length ?? null, flash: document.querySelector('#flash')?.innerText?.replace(/\\s+/g,' ').trim() ?? null, cookies: document.cookie.split(';').map(c => c.split('=')[0].trim()).filter(Boolean)})` });
  try {
    return JSON.parse(r.body.data.markdown);
  } catch {
    return { raw: r.body };
  }
};
const stop = async (sid: string) => {
  const t0 = performance.now();
  const r = await api('DELETE', `/sessions/${sid}/stop`, undefined, { log });
  return { status: r.status, ms: Math.round(performance.now() - t0), close_reason: r.body?.close_reason };
};

try {
  // ---------- 5. Profiles ----------
  const p = await api('POST', '/profiles/create', { name: 'browsy-explore-probe' }, { log });
  out.profileCreate = { status: p.status, ms: p.ms, body: p.body };
  made.profile = p.body.profile_id;

  const a = await start({ profile: { id: made.profile, persist: true } });
  out.sessionA_start = { status: a.status, ms: a.ms, profileEcho: a.body?.profile ?? null };
  const A = a.body.session_id;
  await exec(A, { type: 'goto', url: `${SITE}/login` });
  await exec(A, { type: 'fill', selector: '#username', value: TEST_USER });
  await exec(A, { type: 'fill', selector: '#password', value: TEST_PASS });
  await exec(A, { type: 'click', selector: 'button[type=submit]' });
  await sleep(1000);
  out.sessionA_afterLogin = await pageState(A);
  const sc = await api('GET', `/sessions/${A}/cookies`, undefined, { log });
  out.sessionA_cookies = { status: sc.status, shape: shape(sc.body), names: (sc.body?.cookies ?? []).map((c: any) => `${c.name}@${c.domain}`) };
  out.sessionA_stop = await stop(A);

  // How long until the profile shows the save?
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) {
    const g = await api('GET', `/profiles/${made.profile}`, undefined, { log });
    if ((g.body?.persisted_domains ?? []).length) {
      out.profileAfterPersist = { afterMs: Math.round(performance.now() - t0), body: g.body };
      break;
    }
    await sleep(1000);
  }
  out.profileAfterPersist ??= { afterMs: Math.round(performance.now() - t0), body: 'no persisted domains after 20 s' };
  const pc = await api('GET', `/profiles/${made.profile}/cookies`, undefined, { log });
  out.profileCookies = { status: pc.status, shape: shape(pc.body), names: (pc.body?.cookies ?? pc.body ?? []).map?.((c: any) => `${c.name}@${c.domain}`) };

  const b = await start({ profile: { id: made.profile } });
  const B = b.body.session_id;
  await exec(B, { type: 'goto', url: `${SITE}/secure` });
  out.sessionB_secure = await pageState(B);
  out.sessionB_stop = await stop(B);

  // ---------- 6. Vaults ----------
  const v = await api('POST', '/vaults/create', { name: 'browsy-explore-probe' }, { log });
  out.vaultCreate = { status: v.status, ms: v.ms, body: v.body };
  made.vault = v.body.vault_id;
  const add = await api('POST', `/vaults/${made.vault}/credentials`, { url: `${SITE}/login`, credentials: { username: TEST_USER, password: TEST_PASS } }, { log });
  out.credAdd = { status: add.status, body: add.body ?? add.text.slice(0, 300) };
  const list = await api('GET', `/vaults/${made.vault}`, undefined, { log });
  out.credList = { status: list.status, body: list.body };
  const get = await api('GET', `/vaults/${made.vault}/credentials?url=${encodeURIComponent(SITE + '/login')}`, undefined, { log });
  out.credGet = { status: get.status, shape: shape(get.body), passwordReturnedPlain: get.body?.credentials?.password === TEST_PASS, usernameReturned: get.body?.credentials?.username };

  const c = await start({ vault_id: made.vault });
  const C = c.body.session_id;
  out.sessionC_start = { status: c.status, vault_echo: c.body?.vault_id ?? '(not in response)' };
  await exec(C, { type: 'goto', url: `${SITE}/login` });
  // Which wire string is the placeholder? Try candidates on the username field and read what landed.
  out.placeholderTrials = [];
  for (const cand of ['USERNAME', '{{USERNAME}}', '<<USERNAME>>', '$USERNAME', '{USERNAME}']) {
    const r = await exec(C, { type: 'fill', selector: '#username', value: cand });
    const st = await pageState(C);
    out.placeholderTrials.push({ value: cand, success: r.body?.success, message: r.body?.message, landed: st.user === TEST_USER ? '<the vault username>' : st.user });
    if (st.user === TEST_USER) break;
  }
  const winner = out.placeholderTrials.find((t: any) => t.landed === '<the vault username>')?.value as string | undefined;
  if (winner) {
    const passPh = winner.replace('USERNAME', 'PASSWORD');
    const r = await exec(C, { type: 'fill', selector: '#password', value: passPh });
    out.passwordFill = { value: passPh, success: r.body?.success, message: r.body?.message, actionEcho: r.body?.action };
    // Does an attached CDP client see the real value? (It is the same browser.)
    try {
      const cdp = await connectCdp(c.body.cdp_url);
      const { targetInfos } = await cdp.send('Target.getTargets');
      const page = targetInfos.find((t: any) => t.type === 'page');
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
      const ev = await cdp.send('Runtime.evaluate', { expression: `document.querySelector('#password').value === ${JSON.stringify(TEST_PASS)}`, returnByValue: true }, sessionId);
      out.cdpSeesRealPassword = ev.result?.value;
      cdp.close();
    } catch (e: any) {
      out.cdpSeesRealPassword = `CDP failed: ${String(e?.message ?? e).slice(0, 200)}`;
    }
    await exec(C, { type: 'click', selector: 'button[type=submit]' });
    await sleep(1000);
    out.sessionC_afterLogin = await pageState(C);
  }
  // act() on a vault session (docs: may 409).
  await exec(C, { type: 'goto', url: `${SITE}/login` });
  const act = await api('POST', `/sessions/${C}/page/act`, { instruction: 'fill the username field with the saved username' }, { log });
  out.actWithVault = { status: act.status, body: act.status === 200 ? { status: act.body?.status, action: act.body?.action, message: act.body?.message } : act.body ?? act.text.slice(0, 400) };
  const steps = await api('GET', `/sessions/${C}/steps`, undefined, { log });
  out.stepsMentionPassword = JSON.stringify(steps.body ?? '').includes(TEST_PASS);
  out.sessionC_stop = await stop(C);
  const steps2 = await api('GET', `/sessions/${C}/steps`, undefined, { log });
  out.stepsAfterStopMentionPassword = JSON.stringify(steps2.body ?? '').includes(TEST_PASS);
} catch (e: any) {
  out.error = String(e?.stack ?? e).slice(0, 800);
} finally {
  for (const sid of made.sessions) await api('DELETE', `/sessions/${sid}/stop`, undefined, { log });
  // ---------- cleanup of what this script created ----------
  if (made.vault) {
    const dc = await api('DELETE', `/vaults/${made.vault}/credentials?url=${encodeURIComponent(SITE + '/login')}`, undefined, { log });
    out.credDelete = { status: dc.status, body: dc.body ?? dc.text.slice(0, 200) };
    const after = await api('GET', `/vaults/${made.vault}`, undefined, { log });
    out.credListAfterDelete = after.body;
    const dv = await api('DELETE', `/vaults/${made.vault}`, undefined, { log });
    out.vaultDelete = { status: dv.status, body: dv.body ?? dv.text.slice(0, 200) };
    const gv = await api('GET', `/vaults/${made.vault}`, undefined, { log });
    out.vaultGetAfterDelete = { status: gv.status, body: gv.body ?? gv.text.slice(0, 200) };
  }
  if (made.profile) {
    const dp = await api('DELETE', `/profiles/${made.profile}`, undefined, { log });
    out.profileDelete = { status: dp.status, body: dp.body ?? dp.text.slice(0, 200) };
    const gp = await api('GET', `/profiles/${made.profile}`, undefined, { log });
    out.profileGetAfterDelete = { status: gp.status, body: gp.body ?? gp.text.slice(0, 200) };
  }
  out.made = made;
  // The test password is public, but keep it out of the files anyway.
  save('05-profile-vault.json', JSON.parse(JSON.stringify(out).split(TEST_PASS).join('<test-password>')));
  print('result', JSON.parse(JSON.stringify(out).split(TEST_PASS).join('<test-password>')));
}
