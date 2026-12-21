// A real run: our agent loop + a real model + a real Notte browser, toward a flight booking.
// It stops before any personal detail is typed. Prints no key; the live-view link goes only to the owner's Telegram chat.
process.loadEnvFile('.env');
import { appendFileSync, writeFileSync } from 'node:fs';
import { runTask } from '../../src/agent/loop.ts';
import { notteBrowser } from '../../src/browser/notte.ts';
import type { EventBody, Inbox, Task, TaskId } from '../../src/contracts.ts';
import { createRouter, endpointsFromEnv } from '../../src/models/router.ts';

const env = process.env;
const router = createRouter(endpointsFromEnv(env));
const model = { endpoint: env.FLIGHT_ENDPOINT ?? 'openai', model: env.FLIGHT_MODEL ?? 'gpt-5.4-mini' };
const TOKEN_CAP = Number(env.FLIGHT_TOKEN_CAP ?? 200_000);
const request = process.argv[2] ?? [
  'Book a one-way flight from Delhi (DEL) to Goa for 1 adult on 10 January 2027, economy, cheapest non-stop option.',
  'Use Cleartrip (https://www.cleartrip.com). If it blocks you or will not load, say so and try one other well-known flight booking site.',
  'Go as far as you can toward the payment page WITHOUT typing any personal detail (no names, phone numbers, emails, logins or card data).',
  'When a page needs a personal detail, a login, or payment, stop and call done.',
  'In your answer say: the flight you picked (airline, times, price), the address of the page you stopped on, exactly which fields that page asks for, and anything that blocked or slowed you.',
].join(' ');

const task: Task = { id: 'flight-1' as TaskId, title: 'Flight to Goa', request, channel: { kind: 'telegram', chatId: Number(env.TELEGRAM_CHAT_ID) }, status: 'running', model, steps: 0, createdAt: Date.now(), updatedAt: Date.now() };
const out = `explore/flight/out/run-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;
writeFileSync(out, '');
const started = Date.now();
const at = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
const tokens = { input: 0, output: 0, cached: 0 };

const telegram = (text: string) =>
  fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: Number(env.TELEGRAM_CHAT_ID), text }) }).catch(() => undefined);

let sessionId = '';
const abort = new AbortController();
const emit = (body: EventBody): void => {
  const safe = body.type === 'browser.opened' ? { ...body, liveViewUrl: body.liveViewUrl ? '<masked>' : undefined } : body;
  appendFileSync(out, JSON.stringify({ t: Date.now() - started, ...safe }) + '\n');
  if (body.type === 'browser.opened') {
    console.log(`[${at()}] browser opened on ${body.provider}; live view ${body.liveViewUrl ? 'sent to Telegram' : 'not provided'}`);
    if (body.liveViewUrl) void telegram(`Flight to Goa\nTest run started. Watch the browser here (link works for 12 hours, treat it as private):\n${body.liveViewUrl}`);
  } else if (body.type === 'step.model') {
    tokens.input += body.usage.input;
    tokens.output += body.usage.output;
    tokens.cached += (body.usage as { cached?: number }).cached ?? 0;
    if (tokens.input > TOKEN_CAP) abort.abort(new Error('token cap'));
    console.log(`[${at()}] model ${body.ms}ms in=${body.usage.input} cached=${(body.usage as { cached?: number }).cached ?? '?'} out=${body.usage.output} ${body.text.replace(/\s+/g, ' ').slice(0, 160)}`);
  } else if (body.type === 'step.action') {
    const r = body.result;
    console.log(`[${at()}]   ${body.record.i}. ${body.record.label ?? body.action.tool} -> ${r.ok ? 'ok' : `FAIL ${r.errorClass}: ${r.message.slice(0, 100)}`} | ${body.record.effect} | ${body.record.urlAfter.slice(0, 90)}`);
  } else if (body.type === 'anomaly') {
    console.log(`[${at()}]   ! ${body.anomaly.type} (${body.anomaly.severity}) -> ${body.remedy.kind}: ${body.remedy.message.slice(0, 140)}`);
  } else if (body.type === 'task.asked') {
    console.log(`[${at()}]   ? asked the person: ${body.question.slice(0, 200)}`);
  }
};

// Nobody is at the keyboard for this run: any question gets one fixed answer that tells the agent to stop.
const inbox: Inbox = {
  drain: () => [],
  next: async () => 'I am not available. Do not type any personal detail and do not try to get past this. Stop here and call done, saying exactly where you are and what this page asks for.',
};

const limit = setTimeout(() => abort.abort(new Error('time limit')), 14 * 60_000);
const outcome = await runTask({ task, complete: (req) => router.complete(model, req), browser: notteBrowser({ apiKey: env.NOTTE_API_KEY!, onSession: (id) => (sessionId = id) }), emit, inbox, signal: abort.signal, maxSteps: 40, contextTokens: 200_000 });
clearTimeout(limit);
console.log(`\n=== ${outcome.kind} after ${at()} | model ${model.endpoint}:${model.model} | tokens in=${tokens.input} (cached ${tokens.cached}) out=${tokens.output} | log ${out}`);
console.log(outcome.kind === 'done' ? outcome.answer : JSON.stringify(outcome));
if (outcome.kind === 'done') await telegram(`Flight to Goa\nTest run finished.\n\n${outcome.answer.slice(0, 3500)}`);

// The replay video is ready about half a minute after the browser stops.
if (sessionId) {
  const auth = { authorization: `Bearer ${env.NOTTE_API_KEY}` };
  for (let attempt = 1; attempt <= 12; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    const res = await fetch(`https://api.notte.cc/sessions/${sessionId}/replay`, { headers: auth });
    if (!res.ok) continue;
    const replay = (await res.json()) as { mp4_url?: string; video_duration_ms?: number };
    if (!replay.mp4_url) continue;
    const video = await fetch(replay.mp4_url);
    const file = out.replace(/\.jsonl$/, '.mp4');
    writeFileSync(file, Buffer.from(await video.arrayBuffer()));
    console.log(`replay video saved: ${file} (${Math.round((replay.video_duration_ms ?? 0) / 1000)} s)`);
    break;
  }
}
