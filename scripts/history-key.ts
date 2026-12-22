// Prints a fresh BROWSY_HISTORY_KEY, for the owner to paste into the live env file (mode 600). This print is
// the one place a key is shown; the service never logs it.
//
//   node scripts/history-key.ts
import { newHistoryKey } from '../src/memory/historyKey.ts';

console.log(`BROWSY_HISTORY_KEY=${newHistoryKey()}`);
