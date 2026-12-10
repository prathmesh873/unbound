import { deliver } from './send.js';
import { buildNoticeEmail } from './templates.js';

// Emails to the owner (the person running the club): instant alerts and the daily summary.

/** The owner's address, or null when OWNER_EMAIL is not set or not an email. */
export function ownerAddress(env) {
  const e = String(env.OWNER_EMAIL || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) ? e : null;
}

/** Instant alerts are on unless OWNER_ALERTS is "off" (the free email plan allows 100 emails a day). */
export const instantAlertsOn = (env) => String(env.OWNER_ALERTS || 'on').trim().toLowerCase() !== 'off';

export async function notifyOwner(env, fetchFn, { subject, heading, body, eventTitle }) {
  const to = ownerAddress(env);
  if (!to) return { status: 'skipped', error: 'OWNER_EMAIL is not set' };
  const { html, text } = buildNoticeEmail({ heading, body, eventTitle, footer: 'UNBOUND admin alert. Turn instant alerts off with OWNER_ALERTS=off in Cloudflare.' });
  return deliver(env, fetchFn, { to: { email: to, name: 'UNBOUND owner' }, subject, html, text });
}

const rupees = (paise) => '₹' + (paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });

/** "Basic x2, Standard x1" from an order's items JSON. */
export function describeItems(order) {
  let items = [];
  try { items = JSON.parse(order.items || '[]'); } catch { items = []; }
  return items.length ? items.map((i) => `${i.name} x${i.qty}`).join(', ') : `${order.quantity} ticket(s)`;
}

/** Someone just bought tickets. `stats` = { tickets } counts live tickets for the run. */
export function bookingAlert({ order, event, stats }) {
  const paid = order.amount > 0 ? `${rupees(order.amount)} (payment ${order.payment_id || 'n/a'})` : (order.member_free ? 'Free, covered by a monthly membership' : 'Free');
  const sold = event.capacity > 0 ? `${stats.tickets} of ${event.capacity} sold (${Math.max(0, event.capacity - stats.tickets)} left)` : `${stats.tickets} sold`;
  return {
    subject: `New booking: ${order.buyer_name} x${order.quantity} for ${event.title} (${order.amount > 0 ? rupees(order.amount) : 'free'})`,
    heading: `${order.buyer_name} booked ${order.quantity} ticket${order.quantity === 1 ? '' : 's'}`,
    eventTitle: event.title,
    body: `Tickets: ${describeItems(order)}\nPaid: ${paid}\n\nName: ${order.buyer_name}\nPhone: ${order.buyer_phone}\nEmail: ${order.buyer_email}\n\nSold so far: ${sold}`,
  };
}

/** Membership events worth knowing about. Renewals that simply work stay quiet. */
export function membershipAlert(plan, who) {
  if (!who) return null;
  const person = `${who.name} (${who.phone}, ${who.email})`;
  if (plan.type === 'subscription.charged' && plan.paidCount === 1) {
    return { subject: `New member: ${who.name}`, heading: `${who.name} joined as a monthly member`, body: `${person}\nFirst payment received. They now have access to every run this month.` };
  }
  if (plan.type === 'subscription.pending') {
    return { subject: `Membership payment failed: ${who.name}`, heading: 'A membership renewal failed', body: `${person}\nRazorpay will retry. They keep access until the month they paid for ends.` };
  }
  if (plan.type === 'subscription.halted') {
    return { subject: `Membership stopped: ${who.name}`, heading: 'A membership was stopped', body: `${person}\nEvery retry failed, so billing has stopped.` };
  }
  if (plan.type === 'subscription.cancelled') {
    return { subject: `Member cancelled: ${who.name}`, heading: 'A member cancelled', body: `${person}\nThey keep access until the month they paid for ends.` };
  }
  return null;
}
