// Stop: if project files changed this turn and memory.yaml did not, send the agent back once to update it.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {}
// Already sent back once this turn: let it end, so this can never loop.
if (input.stop_hook_active) process.exit(0);

const marker = join(root, '.claude', 'hooks', '.turn-start');
if (!existsSync(marker)) process.exit(0);
const turnStart = Number(readFileSync(marker, 'utf8'));
if (!Number.isFinite(turnStart)) process.exit(0);

const WATCHED = ['src', 'test', 'scripts', 'web', 'explore', 'docs', 'package.json', 'tsconfig.json'];
const SKIP = new Set(['node_modules', 'out', 'dist', 'raw', '.venv', 'data']);
const changed = [];
const walk = (path) => {
  let info;
  try {
    info = statSync(path);
  } catch {
    return;
  }
  if (info.isDirectory()) {
    for (const name of readdirSync(path)) if (!SKIP.has(name)) walk(join(path, name));
  } else if (info.mtimeMs > turnStart && changed.length < 50) {
    changed.push(path.slice(root.length + 1).replace(/\\/g, '/'));
  }
};
for (const name of WATCHED) walk(join(root, name));
if (changed.length === 0) process.exit(0);

const memory = join(root, 'memory.yaml');
const memoryUpdated = existsSync(memory) && statSync(memory).mtimeMs > turnStart;
if (memoryUpdated) process.exit(0);

const shown = changed.slice(0, 8).join(', ') + (changed.length > 8 ? ` and ${changed.length - 8} more` : '');
process.stdout.write(
  JSON.stringify({
    decision: 'block',
    reason: `Project files changed this turn (${shown}) but memory.yaml was not updated. Update memory.yaml now: set \`updated\`, set \`now\` to what is in progress (or none), move finished and verified work to \`done\` with its proof, and record any blocker or user decision. Then finish your turn.`,
  }),
);
