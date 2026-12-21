// Renders a stored-span JSONL file the way TraceRoot's detector judge sees it,
// using a copy of frontend/worker/src/detection/judge-input.ts (commit b274c79036).
import { readFileSync } from 'node:fs';
import { buildJudgeInput, JUDGE_INPUT_FORMAT_NOTE } from './judge-input.ts';
const file = process.argv[2];
const r = buildJudgeInput('trace', readFileSync(file, 'utf8'));
console.log(JUDGE_INPUT_FORMAT_NOTE.split('\n')[0], '...');
console.log(r.text);
console.log('STATS', JSON.stringify(r.stats));
