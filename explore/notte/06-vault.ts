// Vault fill with the real placeholder strings (notte_core.credentials: decoy literals, not tokens).
// Creates one vault + one credential for the site's published test login, deletes both at the end.
import { connectCdp } from '../../src/browser/cdp.ts';
import { addSecret, api, print, save, sleep } from './lib.ts';

const SITE = 'https://the-internet.herokuapp.com';
const TEST_USER = 'tomsmith';
const TEST_PASS = 'SuperSecretPassword!'; // published on the site's own login page
addSecret(TEST_PASS);
const PH = { USERNAME: 'cooljohnny1567', PASSWORD: 'mycoolpassword' }; // from notte_core/credentials/__init__.py
const log = '06-vault';
const out: any = {};
let vault = '';
let sid = '';
const exec = (action: any) => api('POST', `/sessions/${sid}/page/execute`, action, { log });
const state = async () => {
  const r = await exec({ type: 'evaluate_js', code: `JSON.stringify({url: location.href, user: document.querySelector('#username')?.value ?? null, passIsReal: (document.querySelector('#password')?.value ?? null) === ${JSON.stringify(TEST_PASS)}, passLen: document.querySelector('#password')?.value?.length ?? null, flash: document.querySelector('#flash')?.innerText?.replace(/\\s+/g,' ').trim() ?? null})` });
  return { evalMessage: r.body?.message?.slice(0, 200), ...(() => { try { return JSON.parse(r.body.data.markdown); } catch { return { raw: r.body }; } })() };
};
try {
  const v = await api('POST', '/vaults/create', { name: 'browsy-explore-probe-2' }, { log });
  vault = v.body.vault_id;
  out.vaultId = vault;
  await api('POST', `/vaults/${vault}/credentials`, { url: `${SITE}/login`, credentials: { username: TEST_USER, password: TEST_PASS } }, { log });
  const s = await api('POST', '/sessions/start', { proxies: false, vault_id: vault, idle_timeout_minutes: 3, max_duration_minutes: 6, tags: { probe: 'browsy-explore' } }, { log });
  sid = s.body.session_id;
  out.session = sid;
  await exec({ type: 'goto', url: `${SITE}/login` });

  const u = await exec({ type: 'fill', selector: '#username', value: PH.USERNAME });
  out.fillUsername = { success: u.body?.success, message: u.body?.message, echoedValue: u.body?.action?.value };
  const p = await exec({ type: 'fill', selector: '#password', value: PH.PASSWORD });
  out.fillPassword = { success: p.body?.success, message: p.body?.message, echoedValue: p.body?.action?.value };
  out.afterFill = await state();

  // The same browser over CDP: does an attached client read the real secret from the DOM?
  try {
    const cdp = await connectCdp(s.body.cdp_url);
    const { targetInfos } = await cdp.send('Target.getTargets');
    const page = targetInfos.find((t: any) => t.type === 'page');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    const ev = await cdp.send('Runtime.evaluate', { expression: `document.querySelector('#password').value === ${JSON.stringify(TEST_PASS)}`, returnByValue: true }, sessionId);
    out.cdpSeesRealPassword = ev.result?.value;
    // And can we type the placeholder over CDP ourselves (bypassing Notte's execute)? It should land as the literal.
    await cdp.send('Runtime.evaluate', { expression: `(() => { const e = document.querySelector('#username'); e.focus(); e.select(); })()` }, sessionId);
    await cdp.send('Input.insertText', { text: PH.USERNAME }, sessionId);
    const ev2 = await cdp.send('Runtime.evaluate', { expression: `document.querySelector('#username').value`, returnByValue: true }, sessionId);
    out.cdpTypedPlaceholderLandsAs = ev2.result?.value;
    cdp.close();
  } catch (e: any) {
    out.cdpError = String(e?.message ?? e).slice(0, 300);
  }
  // Put the vault username back through Notte, then log in.
  await exec({ type: 'fill', selector: '#username', value: PH.USERNAME });
  const form = await exec({ type: 'click', selector: 'button[type=submit]' });
  out.clickLogin = { success: form.body?.success, message: form.body?.message };
  await sleep(1000);
  out.afterLogin = await state();

  // form_fill with placeholders on a fresh load.
  await exec({ type: 'goto', url: `${SITE}/login` });
  const ff = await exec({ type: 'form_fill', value: { username: PH.USERNAME, current_password: PH.PASSWORD } });
  out.formFill = { success: ff.body?.success, message: ff.body?.message?.slice(0, 300) };
  out.afterFormFill = await state();

  const steps = await api('GET', `/sessions/${sid}/steps`, undefined, { log });
  const stepsText = JSON.stringify(steps.body ?? '');
  out.steps = { count: steps.body?.steps?.length, containRealPassword: stepsText.includes(TEST_PASS), containPlaceholder: stepsText.includes(PH.PASSWORD), containRealUsername: stepsText.includes(TEST_USER) };
} catch (e: any) {
  out.error = String(e?.stack ?? e).slice(0, 800);
} finally {
  if (sid) out.stop = (await api('DELETE', `/sessions/${sid}/stop`, undefined, { log })).status;
  if (vault) {
    out.credDelete = (await api('DELETE', `/vaults/${vault}/credentials?url=${encodeURIComponent(SITE + '/login')}`, undefined, { log })).status;
    out.vaultDelete = (await api('DELETE', `/vaults/${vault}`, undefined, { log })).status;
    out.vaultsNow = (await api('GET', '/vaults')).body?.items?.map((x: any) => x.vault_id);
  }
  const clean = JSON.parse(JSON.stringify(out).split(TEST_PASS).join('<test-password>'));
  save('06-vault.json', clean);
  print('vault', clean);
}
