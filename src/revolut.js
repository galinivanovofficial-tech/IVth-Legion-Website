// Revolut payments through the Telegram bot (LEG-118).
// Member: /start -> pays by Revolut -> picks plan -> sends phone. Admin: Approve/Reject button.
// Approve -> single-use invite link is sent to the member; the join handler then lets them in.
import { config } from './config.js';
import { db, now } from './db.js';
import { api } from './telegram.js';

const T = config.telegram;
const PLANS = { monthly: { label: '€89 — 1 month', days: 30 }, yearly: { label: '€799 — 12 months', days: 365 } };

db.exec(`CREATE TABLE IF NOT EXISTS tg_payments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_user_id  TEXT NOT NULL,
  tg_name     TEXT DEFAULT '',
  phone       TEXT DEFAULT '',
  plan        TEXT DEFAULT '',
  status      TEXT NOT NULL,          -- draft | pending | approved | rejected | joined
  invite_link TEXT DEFAULT '',
  paid_until  INTEGER DEFAULT 0,
  created_at  INTEGER NOT NULL,
  decided_at  INTEGER DEFAULT 0
)`);

const Pay = {
  open: tgId => db.prepare(`SELECT * FROM tg_payments WHERE tg_user_id = ? AND status IN ('draft','pending') ORDER BY id DESC`).get(String(tgId)),
  byId: id => db.prepare('SELECT * FROM tg_payments WHERE id = ?').get(id),
  byLink: link => db.prepare(`SELECT * FROM tg_payments WHERE invite_link = ? AND status = 'approved'`).get(link),
  set: (id, f) => db.prepare(`UPDATE tg_payments SET ${Object.keys(f).map(k => k + ' = ?').join(', ')} WHERE id = ?`).run(...Object.values(f), id),
};

const PAY_TEXT = `Hey there, if you would like to start your subscription for The IVth Legion use this Revolut link to pay and join now: ${T.revolutLink}

€89 for First month!
€799 for 12 months (Save 3 months)

After paying, press the button for the plan you paid 👇`;

const send = (chat_id, text, extra = {}) => api('sendMessage', { chat_id, text, ...extra });

// Private messages to the bot.
export async function onPaymentMessage(msg) {
  if (msg.chat?.type !== 'private') return;
  const id = msg.from.id, text = (msg.text || '').trim();
  if (text === '/id') return send(id, `Your Telegram id: ${id}`);
  if (text.startsWith('/start')) {
    return send(id, PAY_TEXT, { reply_markup: { inline_keyboard:
      Object.entries(PLANS).map(([k, p]) => [{ text: `✅ I paid ${p.label}`, callback_data: `plan:${k}` }]) } });
  }
  const p = Pay.open(id);
  const phone = msg.contact?.phone_number || (/^\+?\d[\d\s-]{6,}$/.test(text) ? text : '');
  if (p?.status === 'pending') return send(id, 'Your payment is being checked — the link will arrive here.');
  if (!p) return send(id, 'Send /start to join The IVth Legion.');
  if (!phone) return send(id, 'Please send the phone number linked to your Telegram (or press the button).');
  Pay.set(p.id, { phone: phone.replace(/[\s-]/g, ''), status: 'pending' });
  await send(id, '🙏 Thanks! We are checking your payment. Your personal link will arrive here.',
    { reply_markup: { remove_keyboard: true } });
  const who = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') + (msg.from.username ? ` (@${msg.from.username})` : '');
  return send(T.adminId, `💳 New payment #${p.id}\n${who}\n📱 ${phone}\n📦 ${PLANS[p.plan].label}\n\nCheck Revolut, then:`,
    { reply_markup: { inline_keyboard: [[{ text: '✅ Approve', callback_data: `ok:${p.id}` }, { text: '❌ Reject', callback_data: `no:${p.id}` }]] } });
}

// Button presses.
export async function onPaymentButton(q) {
  const [kind, arg] = String(q.data || '').split(':');
  await api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
  if (kind === 'plan' && PLANS[arg]) {
    const p = Pay.open(q.from.id);
    if (p?.status === 'pending') return send(q.from.id, 'Your payment is already being checked — the link will arrive here.');
    const name = [q.from.first_name, q.from.last_name].filter(Boolean).join(' ');
    if (p) Pay.set(p.id, { plan: arg });
    else db.prepare(`INSERT INTO tg_payments (tg_user_id, tg_name, plan, status, created_at) VALUES (?, ?, ?, 'draft', ?)`).run(String(q.from.id), name, arg, now());
    return send(q.from.id, `Plan: ${PLANS[arg].label}.\nNow send the phone number linked to your Telegram — the one you wrote in the Revolut payment.`,
      { reply_markup: { keyboard: [[{ text: '📱 Share my number', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } });
  }
  if ((kind === 'ok' || kind === 'no') && String(q.from.id) === String(T.adminId)) {
    const p = Pay.byId(Number(arg));
    if (!p || p.status !== 'pending') return send(T.adminId, `#${arg} is already handled.`);
    const done = note => api('editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, text: `${q.message.text}\n\n${note}` });
    if (kind === 'no') {
      Pay.set(p.id, { status: 'rejected', decided_at: now() });
      await send(p.tg_user_id, '❌ We could not find your payment. Please check it and send /start again, or reply here.');
      return done('❌ Rejected');
    }
    const link = await api('createChatInviteLink', {
      chat_id: T.groupId, name: `revolut:${p.id}`, member_limit: 1, expire_date: now() + T.inviteHours * 3600,
    });
    Pay.set(p.id, { status: 'approved', invite_link: link.invite_link, decided_at: now(), paid_until: now() + PLANS[p.plan].days * 86400 });
    await send(p.tg_user_id, `✅ Payment confirmed — welcome to The IVth Legion!\nYour personal link (works once, ${T.inviteHours}h):\n${link.invite_link}`);
    return done('✅ Approved — link sent');
  }
}

// Called by the join handler: is this a link we gave to a paid member?
export function paidJoin(link, tgId) {
  const p = link && Pay.byLink(link);
  if (!p) return false;
  Pay.set(p.id, { status: 'joined', tg_user_id: String(tgId) });
  return true;
}
