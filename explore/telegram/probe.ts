// Read-only look at the bot: who it is, what the owner chat allows, what is waiting. Prints no token.
process.loadEnvFile('.env');
const token = process.env.TELEGRAM_BOT_TOKEN!;
const chatId = Number(process.env.TELEGRAM_CHAT_ID);
export async function tg(method: string, body: Record<string, unknown> = {}) {
  const started = Date.now();
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = (await res.json()) as { ok: boolean; result?: unknown; description?: string; error_code?: number };
  return { ms: Date.now() - started, ...json };
}
const show = (label: string, value: unknown) => console.log(`\n== ${label}\n${JSON.stringify(value, null, 1)}`);
if (import.meta.url.endsWith(process.argv[1]!.replace(/\\/g, '/').split('/').pop()!)) {
  show('getMe', await tg('getMe'));
  show('getChat(owner)', await tg('getChat', { chat_id: chatId }));
  show('getWebhookInfo', await tg('getWebhookInfo'));
  show('getMyCommands', await tg('getMyCommands'));
  const updates = await tg('getUpdates', { timeout: 0, limit: 10 });
  const list = (updates.result as any[]) ?? [];
  show('getUpdates (pending, not confirmed)', { ms: updates.ms, ok: updates.ok, count: list.length, kinds: list.map((u) => Object.keys(u).filter((k) => k !== 'update_id')), sample: list.slice(-2).map((u) => ({ ...u, message: u.message && { ...u.message, text: u.message.text?.slice(0, 40) } })) });
}
