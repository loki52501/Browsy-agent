process.loadEnvFile('.env');
const auth = { authorization: `Bearer ${process.env.NOTTE_API_KEY}` };
const res = await fetch('https://api.notte.cc/sessions?only_active=true', { headers: auth });
const body = (await res.json()) as any;
const items = body.items ?? body;
console.log(res.status, Array.isArray(items) ? items.map((s: any) => ({ id: s.session_id, status: s.status, created: s.created_at, last: s.last_accessed_at, proxies: s.proxies, tags: s.tags })) : JSON.stringify(body).slice(0, 300));
if (process.argv[2]) console.log('stop', process.argv[2], (await fetch(`https://api.notte.cc/sessions/${process.argv[2]}/stop`, { method: 'DELETE', headers: auth })).status);
