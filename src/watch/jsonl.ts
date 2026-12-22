// An append-only JSONL file, the storage under the recipe library, the flags, the fixes and the baselines.
// Given a Log instead (a Postgres table, src/pgLog.ts), that is the storage. Without either it lives in memory only (tests).
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Log<T> {
  /** Every line written so far, oldest first. A line cut short by a crash is skipped. */
  read(): T[];
  append(entry: T): void;
}

/** Where a log is kept: a file, a Log of another kind, or nothing (memory only). */
export type LogPlace<T> = string | Log<T> | undefined;

export function openLog<T>(file?: LogPlace<T>): Log<T> {
  if (typeof file === 'object') return file;
  if (!file) {
    const lines: T[] = [];
    return { read: () => structuredClone(lines), append: (entry) => void lines.push(structuredClone(entry)) };
  }
  mkdirSync(dirname(file), { recursive: true });
  return {
    read() {
      if (!existsSync(file)) return [];
      const text = readFileSync(file, 'utf8');
      if (text.length > 0 && !text.endsWith('\n')) appendFileSync(file, '\n');
      const out: T[] = [];
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line) as T);
        } catch {
          // A damaged line costs that one record.
        }
      }
      return out;
    },
    append: (entry) => appendFileSync(file, JSON.stringify(entry) + '\n'),
  };
}
