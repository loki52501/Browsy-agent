# Telegram bot: what we found by trying it

Probed on 2026-12-20 with the real bot and the owner's private chat. Scripts: `explore/telegram/probe.ts` (read-only), `explore/telegram/write.ts` (sends test messages).

## What works

| Call | Result | Time from this PC |
|---|---|---|
| `getMe`, `getChat` | Bot and owner chat are readable. The owner chat is `type: private`. | 1.0 to 1.8 s on the first calls, about 0.2 s after |
| `sendMessage` with `reply_markup.inline_keyboard` | Buttons arrive. Returns `message_id`, `date`, `chat`, `from`, `text`, `reply_markup`. | 0.8 s |
| `editMessageText` | A sent message can be rewritten in place, buttons included. Returns `edit_date`. | 0.4 s |
| `sendMessage` with `reply_parameters` | Sent as a reply; the result carries `reply_to_message.message_id`. | 0.45 s |
| `deleteMessage` on the bot's own message | Deleted. | 0.35 s |
| `setMessageReaction` | The bot can react to a message. | 0.35 s |
| `sendChatAction: typing` | Works. | |

## What does not

- **Per-task threads are off.** `getMe` returns `has_topics_enabled: false` and `allows_users_to_create_topics: false`. `createForumTopic` in the private chat fails with `400 Bad Request: the chat is not a forum`. Topic mode has to be switched on for the bot (in BotFather) before a thread per task can exist. Until then, tasks are told apart by reply and by the name at the start of each message.
- **4096 characters is a hard limit.** A 4097-character message fails with `400 Bad Request: message is too long`. Long answers must be split by us.

## Surprises

- **Button taps were not being delivered.** `getWebhookInfo` showed `allowed_updates: ["message"]`, a setting left from earlier use of this bot. A tap on a button arrives as a `callback_query` update, which that setting filters out. Our polling must ask for `["message", "callback_query"]` explicitly. The probe's last call did so, and Telegram remembers the last value sent.
- **The bot has history.** Message ids are already in the 240s and its name is "Notte_caller_bot", so it was used before this project. Its command list (`getMyCommands`) is empty.
- **No webhook is set**, so long polling is free to use. No updates were pending.

## Not tried

- Deleting a message the owner sent (needed for the password path). The docs say a bot can delete incoming messages in a private chat; no owner message was available to test on.
- Receiving a button tap end to end, voice notes, photos, files.
- Threads with topic mode on.

## What the data model must hold because of Telegram

- Per chat: `chat_id` (a number; the owner's is in `TELEGRAM_CHAT_ID`).
- Per message we send about a task: `message_id`, so a reply or a button tap can be traced to its task, and so a status message can be edited in place.
- Per button: `callback_data` is at most 64 bytes, so it carries a short action and task id, not content.
- Per task, optional: `message_thread_id`, only once topic mode is on.
- The polling offset (the last `update_id` confirmed), so a restart does not replay messages.
