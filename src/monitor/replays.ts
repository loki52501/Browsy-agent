// The browser replay videos CATScan plays (src/browser/replay.ts saves them): where they are, how the
// panel serves one (with range requests, so the video can seek), and their retention.
import { createReadStream, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { replayFile, type ReplayMeta } from '../browser/replay.ts';

/** BROWSY_REPLAY_DIR, else <data folder>/replays. */
export const replayDirOf = (env: Record<string, string | undefined>, dataDir: string): string => env.BROWSY_REPLAY_DIR || join(dataDir, 'replays');

export function replayMeta(dir: string, sessionId: string): ReplayMeta | null {
  try {
    return JSON.parse(readFileSync(replayFile(dir, sessionId, 'json'), 'utf8')) as ReplayMeta;
  } catch {
    return null;
  }
}

/** Streams <session>.mp4, the part a Range header asks for when there is one. */
export function serveReplay(dir: string, sessionId: string, req: IncomingMessage, res: ServerResponse): void {
  let file: string;
  try {
    file = replayFile(dir, sessionId, 'mp4');
  } catch {
    return void res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Not a session id.' }));
  }
  if (!existsSync(file)) return void res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'No replay saved for this session (yet).' }));
  const size = statSync(file).size;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  const head = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600' };
  if (!range) {
    res.writeHead(200, { ...head, 'content-length': String(size) });
    return void createReadStream(file).pipe(res);
  }
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start >= size || start > end) return void res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
  res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) });
  createReadStream(file, { start, end }).pipe(res);
}

/** Retention: videos and their meta saved before `cutoff` (epoch ms) are deleted; returns how many videos. */
export function deleteReplaysBefore(dir: string, cutoff: number): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const name of readdirSync(dir)) {
    if (!/\.(mp4|json|part)$/.test(name)) continue;
    const path = join(dir, name);
    if (statSync(path).mtimeMs >= cutoff) continue;
    rmSync(path, { force: true });
    if (name.endsWith('.mp4')) n++;
  }
  return n;
}
