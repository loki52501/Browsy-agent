// Files people sent, one folder per chat under the files folder. A tool may read or upload only what is inside
// the folder of the chat whose request it runs for, so one person's files never reach another's request.
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { ToolFailure } from './failure.ts';

const MIME: Record<string, string> = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json', '.html': 'text/html', '.xml': 'application/xml',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.zip': 'application/zip',
};

export type HeldFile = { path: string; name: string; mime: string; bytes: number };

/** The file `path` names inside `<filesDir>/<chatId>`: a name relative to it, or the full path it was saved at. */
export async function findFile(filesDir: string, chatId: number | undefined, path: string): Promise<HeldFile> {
  if (chatId === undefined) throw new ToolFailure('not_found', 'No files have been received.');
  const root = await realpath(join(filesDir, String(chatId))).catch(() => {
    throw new ToolFailure('not_found', 'No files have been received.');
  });
  const wanted = isAbsolute(path) ? path : resolve(root, path);
  const real = await realpath(wanted).catch(() => {
    throw new ToolFailure('not_found', `There is no file "${path}" among the files the person sent.`);
  });
  if (!real.startsWith(root + sep)) throw new ToolFailure('not_allowed', `"${path}" is not one of the files the person sent.`);
  const info = await stat(real);
  if (!info.isFile()) throw new ToolFailure('bad_args', `"${path}" is not a file.`);
  return { path: real, name: basename(real), mime: MIME[extname(real).toLowerCase()] ?? 'application/octet-stream', bytes: info.size };
}

export const readHeld = (file: HeldFile): Promise<Buffer> => readFile(file.path);
