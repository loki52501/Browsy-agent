// SessionStart: put memory.yaml in front of the agent, with the rule for keeping it current.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const file = join(process.env.CLAUDE_PROJECT_DIR ?? process.cwd(), 'memory.yaml');
const memory = existsSync(file) ? readFileSync(file, 'utf8') : '(memory.yaml is missing: create it at the project root)';
const context = [
  'Project working memory (memory.yaml at the project root). Read it before doing anything.',
  'Keep it current as you work: set `now` when you start a piece of work, move it to `done` with its proof when it is finished and verified, and record blockers and user decisions.',
  'A hook stops a turn from ending if project files changed and memory.yaml did not.',
  '',
  memory,
].join('\n');
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } }));
