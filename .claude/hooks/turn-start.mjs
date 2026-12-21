// UserPromptSubmit: note when this turn began, so the Stop hook can tell what changed during it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(process.env.CLAUDE_PROJECT_DIR ?? process.cwd(), '.claude', 'hooks');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, '.turn-start'), String(Date.now()));
