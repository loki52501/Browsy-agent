// A Notte session's replay video, kept for CATScan: when the session has stopped, its replay is ready
// about 30 s later (docs/explore/notte.md). It is downloaded into the replay folder as <session>.mp4,
// with <session>.json holding when the video starts, so a step can be found in it. Notte's presigned
// mp4_url is used once, here, and never stored, logged or shown.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type ReplayMeta = { sessionId: string; videoStartMs: number | null; videoDurationMs: number | null; bytes: number; savedAt: number };

const SESSION = /^[A-Za-z0-9-]{8,80}$/;
/** A session id as a file name: what Notte gives is a UUID, anything else is refused. */
export const replayFile = (dir: string, sessionId: string, ext: 'mp4' | 'json'): string => {
  if (!SESSION.test(sessionId)) throw new Error('not a session id');
  return join(dir, `${sessionId}.${ext}`);
};

/**
 * Waits for the replay (every `pollMs`, up to `waitMs`), downloads it and writes the meta file.
 * Resolves with the meta, or null when the replay never came.
 */
export async function saveReplay(opts: { apiKey: string; baseUrl?: string; sessionId: string; dir: string; waitMs?: number; pollMs?: number; fetch?: typeof fetch }): Promise<ReplayMeta | null> {
  const base = (opts.baseUrl ?? 'https://api.notte.cc').replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const until = Date.now() + (opts.waitMs ?? 180_000);
  const headers = { authorization: `Bearer ${opts.apiKey}` };
  mkdirSync(opts.dir, { recursive: true });
  const mp4 = replayFile(opts.dir, opts.sessionId, 'mp4');
  for (;;) {
    const res = await doFetch(`${base}/sessions/${encodeURIComponent(opts.sessionId)}/replay`, { headers }).catch(() => null);
    const body = res && res.ok ? ((await res.json().catch(() => null)) as { mp4_url?: unknown; video_start_ms?: unknown; video_duration_ms?: unknown } | null) : null;
    if (body && typeof body.mp4_url === 'string') {
      const video = await doFetch(body.mp4_url);
      if (!video.ok) return null;
      const bytes = Buffer.from(await video.arrayBuffer());
      writeFileSync(`${mp4}.part`, bytes);
      renameSync(`${mp4}.part`, mp4);
      const meta: ReplayMeta = {
        sessionId: opts.sessionId,
        videoStartMs: typeof body.video_start_ms === 'number' ? body.video_start_ms : null,
        videoDurationMs: typeof body.video_duration_ms === 'number' ? body.video_duration_ms : null,
        bytes: bytes.length,
        savedAt: Date.now(),
      };
      writeFileSync(replayFile(opts.dir, opts.sessionId, 'json'), JSON.stringify(meta));
      return meta;
    }
    if (Date.now() >= until) return null;
    await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 5000));
  }
}
