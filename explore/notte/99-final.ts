// Final state: active sessions, and whether any profile/vault/function/share created by the probes remains.
import { api, print } from './lib.ts';
const active = await api('GET', '/sessions?only_active=true&page_size=100');
const profiles = await api('GET', '/profiles?page_size=100');
const vaults = await api('GET', '/vaults?page_size=100');
const fns = await api('GET', '/functions?page_size=100');
const usage = await api('GET', '/usage');
print('final', {
  activeSessions: active.body?.items?.map((s: any) => ({ id: s.session_id, tags: s.tags })),
  profiles: profiles.body?.items?.map((p: any) => `${p.profile_id} ${p.name}`),
  vaults: vaults.body?.items?.map((v: any) => `${v.vault_id} ${v.name}`),
  functions: fns.body?.items?.map((f: any) => f.function_id),
  usage: { total_cost: usage.body?.total_cost, proxy: usage.body?.proxy_usage_cost, browser: usage.body?.browser_usage_cost, llm: usage.body?.llm_usage_cost, functions: usage.body?.function_usage_cost, sessions: usage.body?.session_count },
});
