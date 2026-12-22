// 11. Can a view-only share be embedded? Creates a session and a view share, then tries the places a
// share token might open: the API's view endpoint with the token as bearer or as ?token=, and the
// console pages /share/<token> and /static/viewer?share=<token>. Prints status codes, the frame
// headers and any JWT's cap claim only; never the token or a link. Revokes the share and stops the session.
process.loadEnvFile('.env');
const key = process.env.NOTTE_API_KEY ?? '';
const auth = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
const start = (await (await fetch('https://api.notte.cc/sessions/start', { method: 'POST', headers: auth, body: JSON.stringify({ idle_timeout_minutes: 3, max_duration_minutes: 5, proxies: false }) })).json()) as any;
const sid = start.session_id as string;
const mask = (text: string, token: string) => text.split(token).join('[share]').replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[jwt]').replace(/wss?:\/\/[^\s"']+/g, '[ws]').replace(/https:\/\/console\.notte\.cc[^\s"']*/g, '[console]');
const claims = (text: string) => [...text.matchAll(/eyJ[\w-]+\.([\w-]+)\.[\w-]+/g)].map((m) => { try { const c = JSON.parse(Buffer.from(m[1]!, 'base64url').toString()); return { cap: c.cap, role: c.role, life: c.exp - c.iat }; } catch { return null; } });
let shareId = '';
try {
  const share = (await (await fetch(`https://api.notte.cc/sessions/${sid}/shares`, { method: 'POST', headers: auth, body: JSON.stringify({ expires_in_minutes: 10 }) })).json()) as any;
  shareId = share.id;
  const token = share.token as string;
  console.log('share capability:', share.capability, '| token shape:', token.slice(0, 7) + '…');
  const tries: Array<[string, string, Record<string, string>]> = [
    ['api view, bearer', 'https://api.notte.cc/session-shares/view', { authorization: `Bearer ${token}` }],
    ['api view, ?token', `https://api.notte.cc/session-shares/view?token=${token}`, {}],
    ['api view, ?share_token', `https://api.notte.cc/session-shares/view?share_token=${token}`, {}],
    ['console /share/<token>', `https://console.notte.cc/share/${token}`, {}],
    ['console /s/<token>', `https://console.notte.cc/s/${token}`, {}],
    ['console viewer ?share=', `https://console.notte.cc/static/viewer?share=${token}`, {}],
  ];
  for (const [label, url, headers] of tries) {
    const r = await fetch(url, { headers, redirect: 'manual' });
    const text = await r.text();
    console.log(`${label}: ${r.status} | x-frame-options ${r.headers.get('x-frame-options') ?? '-'} | csp frame-ancestors ${/frame-ancestors[^;]*/.exec(r.headers.get('content-security-policy') ?? '')?.[0] ?? '-'} | location ${r.headers.get('location') ? mask(r.headers.get('location')!, token) : '-'} | jwt ${JSON.stringify(claims(text + (r.headers.get('location') ?? '')))} | body ${mask(text, token).replace(/\s+/g, ' ').slice(0, 160)}`);
  }
} finally {
  if (shareId) console.log('revoke:', (await fetch(`https://api.notte.cc/sessions/${sid}/shares/${shareId}`, { method: 'DELETE', headers: auth })).status);
  console.log('stop:', (await fetch(`https://api.notte.cc/sessions/${sid}/stop`, { method: 'DELETE', headers: auth })).status);
}
