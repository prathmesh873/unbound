import * as ev from './events_db.js';
import { deliver, buildNoticeEmail } from './email.js';
import { ownerAddress, describeItems } from './owner.js';

const IST_OFFSET = 19800; // +05:30
const rupees = (paise) => '₹' + (paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const fmtDay = (ts) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(ts * 1000));
const fmtWhen = (ts) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(ts * 1000));

/** The current India-time calendar day as [from, to) in unix seconds. */
export function istDayWindow(now) {
  const from = Math.floor((now + IST_OFFSET) / 86400) * 86400 - IST_OFFSET;
  return { from, to: from + 86400 };
}

/** Everything that happened in the India-time day containing `now`, plus a snapshot of upcoming runs. */
export async function buildSummary(DB, now) {
  const { from, to } = istDayWindow(now);
  const all = async (sql, ...p) => (await DB.prepare(sql).bind(...p).all()).results;

  const orders = await all(
    `SELECT o.id, o.buyer_name, o.quantity, o.amount, o.items, o.member_free, o.source, e.title, e.slug
     FROM orders o JOIN events e ON e.slug = o.event_slug
     WHERE o.status = 'paid' AND o.paid_at >= ?1 AND o.paid_at < ?2 ORDER BY o.paid_at ASC`, from, to);

  const memberPayments = await all(
    `SELECT m.name, m.phone, p.amount, s.paid_count
     FROM payments p JOIN members m ON m.id = p.member_id JOIN subscriptions s ON s.id = p.subscription_id
     WHERE p.status = 'captured' AND p.created_at >= ?1 AND p.created_at < ?2 ORDER BY p.created_at ASC`, from, to);
  const failedMemberPayments = Number((await DB.prepare(
    `SELECT COUNT(*) AS n FROM payments WHERE status = 'failed' AND created_at >= ?1 AND created_at < ?2`).bind(from, to).first()).n);
  const cancelledTickets = Number((await DB.prepare(
    `SELECT COUNT(*) AS n FROM admin_log WHERE action = 'ticket.cancel' AND at >= ?1 AND at < ?2`).bind(from, to).first()).n);

  const upcoming = [];
  for (const e of await all(`SELECT * FROM events WHERE status IN ('published', 'unlisted') AND starts_at > ?1 ORDER BY starts_at ASC LIMIT 5`, now)) {
    const stats = await ev.eventStats(DB, e.slug);
    upcoming.push({ title: e.title, starts_at: e.starts_at, capacity: e.capacity, sold: stats.tickets });
  }

  const byRun = new Map();
  for (const o of orders) {
    const r = byRun.get(o.slug) || { title: o.title, slug: o.slug, tickets: 0, revenue: 0 };
    r.tickets += o.quantity; r.revenue += o.amount;
    byRun.set(o.slug, r);
  }
  for (const r of byRun.values()) {
    const stats = await ev.eventStats(DB, r.slug);
    const event = await ev.getEvent(DB, r.slug);
    r.totalSold = stats.tickets; r.capacity = event.capacity;
  }

  return {
    from, to, dayLabel: fmtDay(from), orders, runs: [...byRun.values()], memberPayments, failedMemberPayments, cancelledTickets, upcoming,
    ticketsToday: orders.reduce((n, o) => n + o.quantity, 0),
    revenueToday: orders.reduce((n, o) => n + o.amount, 0),
    activity: orders.length + memberPayments.length + failedMemberPayments + cancelledTickets,
  };
}

export function formatSummary(s) {
  const parts = [];
  const online = s.orders.filter((o) => o.source !== 'manual');
  const byHand = s.orders.filter((o) => o.source === 'manual');
  if (s.orders.length) {
    parts.push(`Tickets sold today: ${s.ticketsToday} in ${s.orders.length} booking${s.orders.length === 1 ? '' : 's'}.\nMoney received for tickets: ${rupees(s.revenueToday)}.` +
      (byHand.length ? `\nAdded by hand (included above): ${byHand.reduce((n, o) => n + o.quantity, 0)} ticket(s).` : ''));
    for (const r of s.runs) parts.push(`${r.title}: ${r.tickets} sold today (${rupees(r.revenue)}).\nTotal so far: ${r.capacity > 0 ? `${r.totalSold} of ${r.capacity}` : r.totalSold}.`);
    parts.push('Who booked:\n' + s.orders.map((o) => `- ${o.buyer_name}: ${describeItems(o)}${o.amount > 0 ? ` (${rupees(o.amount)})` : o.member_free ? ' (member, free)' : ' (free)'}${o.source === 'manual' ? ' [added by hand]' : ''}`).join('\n'));
  } else {
    parts.push('No ticket sales today.');
  }
  if (s.memberPayments.length) {
    const fresh = s.memberPayments.filter((p) => p.paid_count === 1);
    const total = s.memberPayments.reduce((n, p) => n + p.amount, 0);
    parts.push(`Memberships: ${rupees(total)} received from ${s.memberPayments.length} payment${s.memberPayments.length === 1 ? '' : 's'}.` +
      (fresh.length ? `\nNew members: ${fresh.map((p) => p.name).join(', ')}.` : '\nNo new members, only renewals.'));
  }
  if (s.failedMemberPayments) parts.push(`Failed membership payments today: ${s.failedMemberPayments}. Razorpay retries these automatically.`);
  if (s.cancelledTickets) parts.push(`Tickets you cancelled today: ${s.cancelledTickets}.`);
  if (s.upcoming.length) parts.push('Coming up:\n' + s.upcoming.map((u) => `- ${u.title}, ${fmtWhen(u.starts_at)}: ${u.capacity > 0 ? `${u.sold} of ${u.capacity} sold` : `${u.sold} sold`}`).join('\n'));
  return { subject: `UNBOUND summary for ${s.dayLabel}: ${s.ticketsToday} ticket${s.ticketsToday === 1 ? '' : 's'}, ${rupees(s.revenueToday)}`, heading: `Today's summary: ${s.dayLabel}`, body: parts.join('\n\n') };
}

/** Build and email the summary. Quiet days with nothing coming up send nothing. */
export async function sendSummary(env, fetchFn, now) {
  const to = ownerAddress(env);
  if (!to) return { sent: false, reason: 'OWNER_EMAIL is not set in Cloudflare' };
  const s = await buildSummary(env.DB, now);
  if (!s.activity && !s.upcoming.length) return { sent: false, reason: 'Nothing happened today and no runs are coming up' };
  const msg = formatSummary(s);
  const { html, text } = buildNoticeEmail({ heading: msg.heading, body: msg.body, footer: 'UNBOUND daily summary, sent around 8 PM India time.' });
  const r = await deliver(env, fetchFn, { to: { email: to, name: 'UNBOUND owner' }, subject: msg.subject, html, text });
  return { sent: r.status === 'sent', status: r.status, error: r.error ?? null, to, tickets: s.ticketsToday, revenue: s.revenueToday, bookings: s.orders.length };
}
