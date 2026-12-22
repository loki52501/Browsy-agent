// CATScan's core, ported from the CATS app's monitorCore tests: the tracer, scrub, pricing and the recorder.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { SpanRecord } from '../src/monitor/model.ts';
import { MetricBuffer } from '../src/monitor/metrics.ts';
import { costUsd, pricesFromConfig } from '../src/monitor/pricing.ts';
import { Recorder, type PendingSpan } from '../src/monitor/recorder.ts';
import { PAYLOAD_CAP_BYTES, scrub } from '../src/monitor/scrub.ts';
import type { WriteTelemetryInput } from '../src/monitor/store/TelemetryStore.ts';
import { NOOP_TELEMETRY } from '../src/monitor/Telemetry.ts';
import { Tracer } from '../src/monitor/tracer.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const tick = () => new Promise((r) => setImmediate(r));

/** A tracer on a hand-moved clock whose finished spans land in `spans`. */
function harness(opts: { sinkThrows?: boolean } = {}) {
  let t = 1_000;
  const spans: SpanRecord[] = [];
  const payloads: Array<{ spanId: string; input: unknown; output: unknown }> = [];
  const metrics = new MetricBuffer(() => t);
  const roots: string[] = [];
  const tracer = new Tracer({
    now: () => t,
    metrics,
    price: (model, tokens) => (model === 'm1' ? tokens.input * 0.001 + tokens.output * 0.002 : null),
    stamp: () => ({ codeVersion: 'abc1234', settingsHash: 'h1' }),
    sink: (span, payload) => {
      if (opts.sinkThrows) throw new Error('sink down');
      spans.push(span);
      if (payload) payloads.push({ spanId: span.spanId, input: payload.input, output: payload.output });
    },
    onRootEnd: (traceId) => roots.push(traceId),
  });
  return {
    tracer,
    spans,
    payloads,
    metrics,
    roots,
    at: (ms: number) => {
      t = ms;
    },
    byName: (name: string): SpanRecord => {
      const s = spans.find((x) => x.name === name);
      assert.ok(s, `no span ${name}`);
      return s;
    },
  };
}

describe('tracer', () => {
  test('nests spans under the trace root and stamps the root with the code version', async () => {
    const h = harness();
    h.at(0);
    await h.tracer.trace({ traceId: 'task-1', name: 'Find seats' }, async () => {
      h.at(10);
      await h.tracer.span({ kind: 'tool', name: 'click' }, async () => {
        h.at(20);
        await h.tracer.span({ kind: 'engine', name: 'act' }, async () => {
          h.at(60);
        });
        h.at(70);
      });
      h.at(100);
    });

    const root = h.byName('Find seats');
    const tool = h.byName('click');
    const engine = h.byName('act');
    assert.equal(root.kind, 'task');
    assert.equal(root.layer, 'runner');
    assert.equal(root.traceId, 'task-1');
    assert.equal(root.parentSpanId, null);
    assert.equal(root.agent, 'orchestrator');
    assert.deepEqual([root.durationMs, root.selfMs], [100, 40]);
    assert.equal(root.attrs.codeVersion, 'abc1234');
    assert.equal(root.attrs.settingsHash, 'h1');
    assert.equal(root.attrs.role, 'orchestrator');
    assert.deepEqual([tool.traceId, tool.parentSpanId, tool.layer, tool.startedAt, tool.durationMs, tool.selfMs], ['task-1', root.spanId, 'tools', 10, 60, 20]);
    assert.deepEqual([engine.parentSpanId, engine.durationMs, engine.selfMs], [tool.spanId, 40, 40]);
    assert.deepEqual(h.roots, ['task-1']);
  });

  test('counts side-by-side children once in the parent self time', async () => {
    const h = harness();
    const a = deferred();
    const b = deferred();
    h.at(0);
    const run = h.tracer.trace({ traceId: 't', name: 'root' }, async () => {
      h.at(10);
      await Promise.all([
        h.tracer.span({ kind: 'task', name: 'worker 1', agent: 'worker 1' }, () => a.promise),
        h.tracer.span({ kind: 'task', name: 'worker 2', agent: 'worker 2' }, () => b.promise),
      ]);
      h.at(100);
    });
    await Promise.resolve();
    h.at(50);
    a.resolve();
    await tick();
    h.at(70);
    b.resolve();
    await run;

    assert.deepEqual([h.byName('worker 1').durationMs, h.byName('worker 1').selfMs, h.byName('worker 1').agent], [40, 40, 'worker 1']);
    assert.deepEqual([h.byName('worker 2').durationMs, h.byName('worker 2').selfMs], [60, 60]);
    // 100 ms, minus the union [10, 70] of the children.
    assert.deepEqual([h.byName('root').durationMs, h.byName('root').selfMs], [100, 40]);
  });

  test('marks a throwing fn as an error span and rethrows the same error', async () => {
    const h = harness();
    const boom = new Error('model overloaded');
    await assert.rejects(
      h.tracer.trace({ traceId: 't', name: 'root' }, () =>
        h.tracer.span({ kind: 'llm', name: 'loop' }, async () => {
          throw boom;
        }),
      ),
      (err) => err === boom,
    );
    assert.deepEqual([h.byName('loop').status, h.byName('loop').error], ['error', 'model overloaded']);
    assert.equal(h.byName('root').status, 'error');
  });

  test('calls fn at once, so code that registers a waiter before its first await still does', () => {
    const h = harness();
    let ran = false;
    void h.tracer.span({ kind: 'wait', name: 'ask_user' }, async () => {
      ran = true;
    });
    assert.equal(ran, true);
    let noopRan = false;
    void NOOP_TELEMETRY.span({ kind: 'wait', name: 'ask_user' }, async () => {
      noopRan = true;
    });
    assert.equal(noopRan, true);
  });

  test('prices a model call from its model and tokens, and leaves an unpriced one without cost', async () => {
    const h = harness();
    await h.tracer.span({ kind: 'llm', name: 'priced' }, async (s) => {
      s.update({ model: 'm1', tokens: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 } });
    });
    await h.tracer.span({ kind: 'llm', name: 'unpriced' }, async (s) => {
      s.update({ model: 'm2', tokens: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 } });
    });
    assert.ok(Math.abs((h.byName('priced').costUsd ?? 0) - 1.2) < 1e-10);
    assert.equal(h.byName('unpriced').costUsd, null);
  });

  test('counts, and does not store, spans under minMs or outside a trace when asked', async () => {
    const h = harness();
    h.at(0);
    await h.tracer.trace({ traceId: 't', name: 'root' }, async () => {
      await h.tracer.span({ kind: 'engine', name: 'observe', minMs: 25 }, async () => {
        h.at(10);
      });
      await h.tracer.span({ kind: 'engine', name: 'act', minMs: 25 }, async () => {
        h.at(50);
      });
    });
    await h.tracer.span({ kind: 'engine', name: 'close', inTraceOnly: true }, async () => {});

    assert.deepEqual(h.spans.map((s) => s.name).sort(), ['act', 'root']);
    // The short command's 10 ms stays in the root's own time.
    assert.deepEqual([h.byName('root').durationMs, h.byName('root').selfMs], [50, 10]);
    const counted = h.metrics.drain().map((p) => [p.name, p.count]);
    assert.deepEqual(
      counted.filter(([name]) => name === 'engine.short.observe' || name === 'engine.untraced.close'),
      [
        ['engine.short.observe', 1],
        ['engine.untraced.close', 1],
      ],
    );
  });

  test('moves a message and everything it ran, finished or not, to the task trace once routing names it', async () => {
    const h = harness();
    await h.tracer.span({ kind: 'channel.in', name: 'telegram', agent: 'system' }, async (s) => {
      // The judge names the task before the task exists: its span ends before the join.
      await h.tracer.span({ kind: 'llm', name: 'name_task' }, async () => undefined);
      s.set({ routing: 'started_task' });
      h.tracer.joinTrace('task-9');
    });
    assert.equal(h.byName('telegram').traceId, 'task-9');
    assert.equal(h.byName('name_task').traceId, 'task-9');
    assert.equal(h.byName('name_task').parentSpanId, h.byName('telegram').spanId);
  });

  test('keeps a message that names no task as its own trace, written once nothing in it is open', async () => {
    const h = harness();
    await h.tracer.span({ kind: 'channel.in', name: 'telegram', agent: 'system' }, async () => {
      await h.tracer.span({ kind: 'channel.out', name: 'send' }, async () => undefined);
      assert.equal(h.spans.length, 0, 'held while the message is still being handled');
    });
    assert.equal(h.spans.length, 2);
    assert.equal(h.byName('send').traceId, h.byName('telegram').traceId);
  });

  test('opens a span at the root of a named trace, whatever runs around it', async () => {
    const h = harness();
    await h.tracer.trace({ traceId: 'task-a', name: 'root a' }, () =>
      h.tracer.span({ kind: 'channel.out', name: 'send', traceId: 'task-b', agent: 'system' }, async () => {}),
    );
    const send = h.byName('send');
    assert.deepEqual([send.traceId, send.parentSpanId, send.agent], ['task-b', null, 'system']);
  });

  test('tags calls made after the answer and records finished spans under the current one', async () => {
    const h = harness();
    h.at(0);
    await h.tracer.trace({ traceId: 't', name: 'root' }, async () => {
      await h.tracer.phase('after_answer', () => h.tracer.span({ kind: 'llm', name: 'memory' }, async () => {}));
      h.tracer.record({ kind: 'anomaly', name: 'stall', startedAt: 0, endedAt: 30, attrs: { severity: 'high' } });
      h.at(40);
    });
    assert.equal(h.byName('memory').phase, 'after_answer');
    const anomaly = h.byName('stall');
    assert.deepEqual([anomaly.durationMs, anomaly.selfMs, anomaly.parentSpanId, anomaly.layer], [30, 30, h.byName('root').spanId, 'runner']);
    assert.deepEqual([h.byName('root').phase, h.byName('root').selfMs], ['answer', 10]);
  });

  test('never lets its own failure reach the task', async () => {
    const h = harness({ sinkThrows: true });
    const value = await h.tracer.trace({ traceId: 't', name: 'root' }, () =>
      h.tracer.span({ kind: 'tool', name: 'click' }, async (s) => {
        s.set({ circular: undefined });
        s.payload({ input: { a: 1 } });
        h.tracer.event('resumed');
        h.tracer.annotate({ x: 1 });
        h.tracer.count('x', 1);
        return 42;
      }),
    );
    assert.equal(value, 42);
  });

  test('keeps payloads scrubbed and apart from the span', async () => {
    const h = harness();
    await h.tracer.span({ kind: 'tool', name: 'observe' }, async (s) => {
      s.payload({ input: { query: 'seats' }, output: [{ type: 'image', mediaType: 'image/png', base64Data: 'AAAA'.repeat(100) }] });
    });
    assert.equal(h.byName('observe').hasPayload, true);
    assert.deepEqual(h.payloads[0]?.output, [{ type: 'image', bytes: 300, mediaType: 'image/png' }]);
  });
});

describe('scrub', () => {
  test('turns images into sizes, nested in tool results too', () => {
    const value = {
      messages: [{ role: 'user', content: [{ type: 'tool_result', content: [{ type: 'text', text: 'page' }, { type: 'image', mediaType: 'image/jpeg', base64Data: 'QUJD' }] }] }],
      snapshot: { url: 'https://a.example', screenshotBase64: 'QUJDRA==' },
      dataUrl: 'data:image/png;base64,QUJDRA==',
    };
    const out = scrub(value).value as typeof value;
    assert.deepEqual(out.messages[0]?.content[0], { type: 'tool_result', content: [{ type: 'text', text: 'page' }, { type: 'image', bytes: 3, mediaType: 'image/jpeg' }] });
    assert.deepEqual(out.snapshot, { url: 'https://a.example', screenshotBase64: { type: 'image', bytes: 4 } });
    assert.equal(out.dataUrl, '[image 4 bytes]');
    assert.ok(!JSON.stringify(out).includes('QUJD'));
  });

  test('removes API keys, bearer tokens and Telegram bot tokens', () => {
    // Assembled from parts so the file holds no literal shaped like a real token.
    const botSecret = ['AAF', 'akeTokenForTheScrubberTest', '000000'].join('');
    const text = `key sk-ant-api03-AbCdEf_123 and Authorization: Bearer abc.def.ghi and https://api.telegram.org/bot${['123456789', botSecret].join(':')}/sendMessage`;
    const out = String(scrub(text).value);
    assert.ok(!out.includes('AbCdEf_123'));
    assert.ok(!out.includes('abc.def.ghi'));
    assert.ok(!out.includes(botSecret));
  });

  test("leaves the caller's object untouched", () => {
    const value = { content: [{ type: 'image', mediaType: 'image/png', base64Data: 'QUJD' }] };
    scrub(value);
    assert.equal(value.content[0]?.base64Data, 'QUJD');
  });
});

describe('pricing', () => {
  const close = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-10, `${a} is not ${b}`);

  test('prices Opus 5.5 at $4 in, $20 out, $0.20 cache read and $5 cache write per million', () => {
    close(costUsd('claude-opus-5-5', { input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 10_000 }), 4 + 2 + 0.4 + 0.05);
  });

  test('prices Haiku 5.5 by prompt length: over 100,000 prompt tokens pays the higher prices', () => {
    close(costUsd('claude-haiku-5-5', { input: 50_000, output: 1_000, cacheRead: 0, cacheWrite: 0 }), 0.005 + 0.0005);
    close(costUsd('claude-haiku-5-5', { input: 20_000, output: 1_000, cacheRead: 90_000, cacheWrite: 0 }), 0.01 + 0.0025 + 0.0045);
  });

  test('matches a dated snapshot id and gives no price for an unknown model', () => {
    close(costUsd('claude-haiku-4-5-20251001', { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }), 1);
    assert.equal(costUsd('claude-unknown-9', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }), null);
    assert.equal(costUsd('gpt-5.5', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }), null);
  });

  test('prices another model only from MONITOR_PRICES, an endpoint:model entry first', () => {
    const table = pricesFromConfig('{"gpt-5.5": {"input": 1, "output": 10, "cacheRead": 0.1}, "proxy:gpt-5.5": {"input": 2, "output": 20}}');
    close(costUsd('gpt-5.5', { input: 1_000_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 0 }, table, 'openai'), 1 + 1 + 0.1);
    close(costUsd('gpt-5.5', { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, table, 'proxy'), 2);
    close(costUsd('claude-opus-5-5', { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, table), 4);
    assert.throws(() => pricesFromConfig('{"gpt-5.5": {"input": 1}}'), /needs numbers/);
    assert.throws(() => pricesFromConfig('not json'), /not valid JSON/);
  });
});

function pending(i: number, payload: PendingSpan['payload'] = null): PendingSpan {
  return {
    span: {
      spanId: `s${i}`,
      traceId: 't',
      parentSpanId: null,
      kind: 'engine',
      layer: 'tools',
      name: `cmd ${i}`,
      agent: 'lead',
      phase: 'answer',
      status: 'ok',
      error: null,
      startedAt: i,
      durationMs: 30,
      selfMs: 30,
      model: null,
      providerId: null,
      tokens: null,
      costUsd: null,
      site: null,
      attrs: {},
      hasPayload: payload !== null,
    },
    payload,
  };
}

function recorderHarness(opts: { failures?: number; maxSpans?: number; maxPayloadBytes?: number; flushMs?: number; write?: () => Promise<void> } = {}) {
  const writes: WriteTelemetryInput[] = [];
  let failuresLeft = opts.failures ?? 0;
  const metrics = new MetricBuffer();
  const recorder = new Recorder({
    write:
      opts.write ??
      (async (batch) => {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error('disk full');
        }
        writes.push(structuredClone(batch));
      }),
    metrics,
    maxSpans: opts.maxSpans,
    maxPayloadBytes: opts.maxPayloadBytes,
    flushMs: opts.flushMs,
  });
  return {
    recorder,
    writes,
    stored: () => writes.flatMap((w) => w.spans.map((s) => s.spanId)),
    storedMetric: (name: string) => writes.flatMap((w) => w.metrics).filter((m) => m.name === name).reduce((n, m) => n + m.value, 0),
    setFailures: (n: number) => {
      failuresLeft = n;
    },
  };
}

describe('recorder', () => {
  test('writes in batches of at most 200 spans', async () => {
    const h = recorderHarness();
    for (let i = 0; i < 450; i++) h.recorder.push(pending(i));
    await h.recorder.flush();
    assert.deepEqual(h.writes.map((w) => w.spans.length), [200, 200, 50]);
    assert.equal(h.stored().length, 450);
  });

  test('writes on its own within the flush interval', async () => {
    const h = recorderHarness({ flushMs: 20 });
    h.recorder.push(pending(1));
    assert.equal(h.writes.length, 0);
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(h.stored(), ['s1']);
  });

  test('never makes the caller wait, and drops the oldest spans over its cap while the store hangs', async () => {
    const hung = new Promise<void>(() => undefined);
    const h = recorderHarness({ maxSpans: 50, write: () => hung, flushMs: 1 });
    const started = performance.now();
    for (let i = 0; i < 2_000; i++) h.recorder.push(pending(i));
    const pushMs = performance.now() - started;
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 2_000; i < 2_100; i++) h.recorder.push(pending(i));
    assert.ok(pushMs < 500, `2,000 pushes took ${pushMs.toFixed(1)} ms`);
    assert.ok(h.recorder.queued <= 50, `queue is capped (${h.recorder.queued})`);
    assert.ok(h.recorder.dropped >= 2_100 - 50 - 200, `dropped ${h.recorder.dropped}`);
  });

  test('drops the oldest spans over the cap and counts them', async () => {
    const h = recorderHarness({ maxSpans: 5 });
    for (let i = 0; i < 8; i++) h.recorder.push(pending(i));
    await h.recorder.flush();
    assert.deepEqual(h.stored(), ['s3', 's4', 's5', 's6', 's7']);
    assert.equal(h.recorder.dropped, 3);
    assert.equal(h.storedMetric('monitor.dropped_spans'), 3);
  });

  test('drops payloads before spans when payloads pass their cap', async () => {
    const h = recorderHarness({ maxPayloadBytes: 1_000 });
    for (let i = 0; i < 3; i++) h.recorder.push(pending(i, { input: 'x'.repeat(600), output: null, approxBytes: 600 }));
    await h.recorder.flush();
    assert.deepEqual(h.stored(), ['s0', 's1', 's2']);
    assert.deepEqual(h.writes.flatMap((w) => w.payloads.map((p) => p.spanId)), ['s2']);
    assert.deepEqual(h.writes.flatMap((w) => w.spans).map((s) => s.hasPayload), [false, false, true]);
  });

  test('tries a failed batch once more, then drops and counts it, and never throws to the caller', async () => {
    const h = recorderHarness({ failures: 1 });
    h.recorder.push(pending(1));
    await h.recorder.flush();
    assert.deepEqual(h.stored(), ['s1']);

    h.setFailures(2);
    h.recorder.push(pending(2));
    await h.recorder.flush();
    assert.deepEqual(h.stored(), ['s1']);
    assert.equal(h.recorder.dropped, 1);

    h.recorder.push(pending(3));
    await h.recorder.flush();
    assert.deepEqual(h.stored(), ['s1', 's3']);
    assert.equal(h.storedMetric('monitor.dropped_spans'), 1);
  });

  test('cuts each side of a payload at 256 KB with a note of its real size', async () => {
    const h = recorderHarness();
    const big = 'y'.repeat(PAYLOAD_CAP_BYTES + 5_000);
    h.recorder.push(pending(1, { input: big, output: { ok: true }, approxBytes: big.length }));
    await h.recorder.flush();
    const p = h.writes[0]?.payloads[0];
    assert.ok(p);
    assert.equal(p.inputBytes, PAYLOAD_CAP_BYTES + 5_002);
    assert.equal((p.input as { truncated: boolean; bytes: number }).truncated, true);
    assert.equal((p.input as { bytes: number }).bytes, PAYLOAD_CAP_BYTES + 5_002);
    assert.ok(JSON.stringify(p.input).length < PAYLOAD_CAP_BYTES + 200);
    assert.deepEqual(p.output, { ok: true });
  });

  test('stores a shared system prompt once and points each payload at it', async () => {
    const h = recorderHarness();
    const system = 'You are Browsy.';
    h.recorder.push(pending(1, { input: { messages: ['a'] }, output: null, approxBytes: 10, shared: { system } }));
    h.recorder.push(pending(2, { input: { messages: ['b'] }, output: null, approxBytes: 10, shared: { system } }));
    await h.recorder.flush();
    const payloads = h.writes.flatMap((w) => w.payloads);
    const blobs = payloads.filter((p) => p.spanId.startsWith('sha256:'));
    assert.equal(blobs.length, 1);
    assert.equal(blobs[0]?.input, system);
    assert.deepEqual(payloads.find((p) => p.spanId === 's1')?.input, { messages: ['a'], system: { blob: blobs[0]?.spanId } });
  });

  test('flushes what is queued when stopped', async () => {
    const h = recorderHarness();
    h.recorder.push(pending(1));
    await h.recorder.stop();
    assert.deepEqual(h.stored(), ['s1']);
  });
});
