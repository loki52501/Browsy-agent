process.loadEnvFile('.env');
const base = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
console.log('base host:', new URL(base).host);
const res = await fetch(base + '/models', { headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}` } });
const body = (await res.json()) as any;
if (!res.ok) console.log(res.status, JSON.stringify(body).replace(process.env.OPENAI_API_KEY!, '***').slice(0, 400));
else console.log(body.data.map((m: any) => m.id).sort().join('\n'));
