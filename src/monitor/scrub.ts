// Makes a payload safe and small enough to keep: pictures become sizes (their bytes are never
// stored), API keys, bearer tokens and Telegram bot tokens are removed. A structural copy, so the
// caller's objects are never changed and later changes to them do not reach what was recorded.

/** Each side of a payload is cut here, with a note of its real size. */
export const PAYLOAD_CAP_BYTES = 256 * 1024;

const MAX_DEPTH = 40;
const DATA_URL = /data:image\/[a-z.+-]+;base64,([A-Za-z0-9+/=]+)/gi;
const API_KEY = /\bsk-[A-Za-z0-9][A-Za-z0-9_-]{8,}/g;
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
/** A Telegram bot token: the bot's id, a colon, and 35 characters. In a URL it follows "bot", so no word boundary. */
const BOT_TOKEN = /(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g;
/** Notte links (the interactive viewer, CDP and debug addresses) give control of the browser; a share token gives a view. */
const NOTTE_LINK = /\b(?:https?|wss?):\/\/[^\s"'<>]*notte\.cc[^\s"'<>]*/gi;
const SHARE_TOKEN = /\bnshare_[A-Za-z0-9_-]{6,}/g;
/** Keys of other services: smol's smk_ keys, and the signature of a presigned address (a replay video's mp4_url). */
const OTHER_KEY = /\bsmk_[A-Za-z0-9_-]{8,}/g;
const SIGNED_URL = /\bhttps?:\/\/[^\s"'<>]*[?&](?:X-Amz-Signature|X-Amz-Credential|Signature|sig|token)=[^\s"'<>]*/gi;
/** A field whose name says it holds a secret keeps no string value. */
const SECRET_FIELD = /(?:^|[_-])(?:password|passwd|secret|token|apikey|api_key|authorization|cookie|jwt)$/i;

function base64Bytes(b64: string): number {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

export function scrubString(text: string): string {
  let out = text;
  if (out.includes('data:image/')) out = out.replace(DATA_URL, (_m, b64: string) => `[image ${base64Bytes(b64)} bytes]`);
  if (out.includes('sk-')) out = out.replace(API_KEY, 'sk-…');
  if (/bearer/i.test(out)) out = out.replace(BEARER, '$1 …');
  if (out.includes(':')) out = out.replace(BOT_TOKEN, '…');
  if (/notte\.cc/i.test(out)) out = out.replace(NOTTE_LINK, '[notte link]');
  if (out.includes('nshare_')) out = out.replace(SHARE_TOKEN, '[share token]');
  if (out.includes('smk_')) out = out.replace(OTHER_KEY, 'smk_…');
  if (out.includes('=')) out = out.replace(SIGNED_URL, '[signed link]');
  return out;
}

/** The scrubbed copy and its rough size (string lengths), for the recorder's memory cap. */
export function scrub(value: unknown): { value: unknown; approxBytes: number } {
  let approxBytes = 0;
  const seen = new WeakSet<object>();

  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') {
      approxBytes += v.length;
      return scrubString(v);
    }
    if (v === null || typeof v !== 'object') {
      approxBytes += 8;
      return typeof v === 'function' || typeof v === 'symbol' ? undefined : v;
    }
    if (depth > MAX_DEPTH) return '[too deep]';
    if (seen.has(v)) return '[cycle]';
    seen.add(v);
    if (v instanceof Uint8Array) return { type: 'binary', bytes: v.byteLength };
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map((item) => walk(item, depth + 1));

    const obj = v as Record<string, unknown>;
    if (obj.type === 'image' && typeof obj.base64Data === 'string') {
      return { type: 'image', bytes: base64Bytes(obj.base64Data), mediaType: obj.mediaType };
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(obj)) {
      if (typeof item === 'string' && item !== '' && SECRET_FIELD.test(key)) {
        out[key] = '[redacted]';
        continue;
      }
      if (key === 'screenshotBase64' && typeof item === 'string') {
        out[key] = { type: 'image', bytes: base64Bytes(item) };
        continue;
      }
      out[key] = walk(item, depth + 1);
    }
    return out;
  };

  return { value: walk(value, 0), approxBytes };
}

/** JSON of one side of a payload, cut at the cap with its real size noted. */
export function capPayloadSide(value: unknown): { value: unknown; bytes: number } {
  if (value === undefined || value === null) return { value: null, bytes: 0 };
  const json = JSON.stringify(value) ?? 'null';
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes <= PAYLOAD_CAP_BYTES) return { value, bytes };
  const text = Buffer.from(json, 'utf8').subarray(0, PAYLOAD_CAP_BYTES).toString('utf8');
  return { value: { truncated: true, bytes, text }, bytes };
}
