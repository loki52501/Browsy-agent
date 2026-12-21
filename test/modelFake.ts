// A fake model provider on a local port, and small builders, shared by the test/model*.test.ts files.
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Item, Tool, ToolFamily, ToolResult } from '../src/contracts.ts';

export type Seen = { url: string; headers: IncomingMessage['headers']; body: any };

/** Answers each request with the next queued JSON body and records what it was sent. */
export async function fakeProvider(): Promise<{ base: string; seen: Seen[]; reply(...bodies: unknown[]): void; close(): void }> {
  const seen: Seen[] = [];
  const queue: unknown[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : undefined });
      const body = queue.shift();
      if (body === undefined) res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"no reply queued"}');
      else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    reply(...bodies) {
      seen.length = 0;
      queue.length = 0;
      queue.push(...bodies);
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Assembled at run time, so no file holds a literal shaped like a real key. */
export const fakeKey = (): string => ['test', 'key', 'for', 'the', 'fake', 'provider'].join('-');

export function tool(name: string, family: ToolFamily = 'browser', properties: Record<string, unknown> = {}): Tool {
  return {
    name,
    description: `The ${name} tool.`,
    inputs: { type: 'object', properties },
    family,
    levels: ['worker'],
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check: () => ({ ok: true }),
    run: async () => ({ kind: 'ok', output: '' }),
  };
}

export const person = (text: string): Item => ({ kind: 'message', role: 'user', text, at: 0 });
export const agent = (text: string): Item => ({ kind: 'message', role: 'assistant', text, at: 0 });
export const called = (id: string, name: string, args: Record<string, unknown> = {}): Item => ({ kind: 'tool_call', id, name, args, at: 0 });
export const result = (callId: string, value: ToolResult | string): Item => ({
  kind: 'tool_result',
  callId,
  result: typeof value === 'string' ? { kind: 'ok', output: value } : value,
  at: 0,
});

/** Items without their timestamps, for comparing. */
export const bare = (items: Item[]): unknown[] => items.map(({ at: _at, ...rest }) => rest);
