// What the bot can do in the owner's private chat. Sends a few clearly marked test messages.
import { tg } from './probe.ts';
const chat_id = Number(process.env.TELEGRAM_CHAT_ID);
const brief = (label: string, r: any, pick?: (x: any) => unknown) => console.log(`\n== ${label} (${r.ms} ms) ok=${r.ok}`, r.ok ? JSON.stringify(pick ? pick(r.result) : r.result) : `${r.error_code} ${r.description}`);

brief('sendChatAction typing', await tg('sendChatAction', { chat_id, action: 'typing' }));
const first = await tg('sendMessage', {
  chat_id,
  text: 'Browsy exploration test 1 of 3\nThis checks buttons. Tap one if you like; nothing happens yet.',
  reply_markup: { inline_keyboard: [[{ text: 'Approve', callback_data: 'approve:t1' }, { text: 'Stop', callback_data: 'stop:t1' }]] },
});
brief('sendMessage with buttons', first, (m) => ({ message_id: m.message_id, date: m.date, keys: Object.keys(m), has_markup: Boolean(m.reply_markup) }));
const id = (first.result as any)?.message_id;
brief('editMessageText', await tg('editMessageText', { chat_id, message_id: id, text: 'Browsy exploration test 1 of 3 (edited)\nA status line can be updated in place.', reply_markup: { inline_keyboard: [[{ text: 'Approve', callback_data: 'approve:t1' }]] } }), (m) => ({ edit_date: m.edit_date }));
const reply = await tg('sendMessage', { chat_id, text: 'Browsy exploration test 2 of 3\nA reply to the message above.', reply_parameters: { message_id: id, allow_sending_without_reply: true } });
brief('sendMessage as reply', reply, (m) => ({ message_id: m.message_id, reply_to: m.reply_to_message?.message_id }));
brief('createForumTopic in private chat', await tg('createForumTopic', { chat_id, name: 'Browsy test topic' }));
const gone = await tg('sendMessage', { chat_id, text: 'Browsy exploration test 3 of 3\nThis one deletes itself.' });
brief('deleteMessage (bot own message)', await tg('deleteMessage', { chat_id, message_id: (gone.result as any)?.message_id }));
brief('sendMessage 4096+ chars', await tg('sendMessage', { chat_id, text: 'x'.repeat(4097) }));
brief('setMessageReaction', await tg('setMessageReaction', { chat_id, message_id: id, reaction: [{ type: 'emoji', emoji: '👍' }] }));
brief('getUpdates allowed_updates incl. callback_query', await tg('getUpdates', { timeout: 0, allowed_updates: ['message', 'callback_query', 'message_reaction'] }), (u) => ({ count: u.length }));
