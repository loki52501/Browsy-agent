// Adds, removes and lists the people Browsy serves, on the same file as the owner's /user command, so no one
// edits the env file by hand. Removing someone keeps what Browsy holds about them. The service reads the file
// at each message, so a change applies without a restart.
//
//   node scripts/users.ts <env file> list
//   node scripts/users.ts <env file> add <chat id> [name]
//   node scripts/users.ts <env file> remove <chat id>
import { openRoster, parseChatId, userCommand, usersFileOf } from '../src/settings/users.ts';

const [envFile, verb, ...rest] = process.argv.slice(2);
if (!envFile || !['list', 'add', 'remove'].includes(verb ?? '')) throw new Error('usage: node scripts/users.ts <env file> list | add <chat id> [name] | remove <chat id>');
process.loadEnvFile(envFile);
const env = process.env;
const envIds = (env.TELEGRAM_ALLOWED_CHAT_IDS ?? '').split(',').map((part) => parseChatId(part)).filter((id) => id !== undefined);
const ownerId = parseChatId(env.BROWSY_OWNER_CHAT_ID);
const roster = openRoster({ file: usersFileOf(env, env.BROWSY_DATA_DIR || 'data'), envIds, ...(ownerId === undefined ? {} : { ownerId }) });
if (roster.owner === undefined) throw new Error('No owner: set TELEGRAM_ALLOWED_CHAT_IDS (or BROWSY_OWNER_CHAT_ID) in the env file first.');
// The same words the owner's Telegram command answers with.
console.log(userCommand(roster, roster.owner, verb === 'list' ? '/users' : `/user ${verb} ${rest.join(' ')}`));
