import { json, readJson } from '../shared/http.js';
import { validateMember } from '../shared/validate.js';
import { nowSeconds, cleanEnv, randomId } from '../shared/util.js';
import { requireAdmin } from '../shared/security.js';
import * as rzpApi from '../razorpay/api.js';
import * as ev from './db.js';
import { fulfillOrder, resendTicketEmail } from './tickets.js';
import { sendNoticeEmail } from '../email/messages.js';
import { buildBasket } from './basket.js';

const bad = (error, status = 400, extra = {}) => json({ error, ...extra }, status);
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function body(request, max = 20000) {
  try { return await readJson(request, max); } catch { return null; }
}

/* ─────────────────────── one ticket: cancel, restore, check in, rename ─────────────────────── */

const TICKET_ACTIONS = ['cancel', 'restore', 'checkin', 'undo-checkin', 'rename'];

export async function handleAdminTicketAction({ request, env, params, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const action = String(params.action || '');
  if (!TICKET_ACTIONS.includes(action)) return bad('Unknown action', 404);

  const code = String(params.code || '').toUpperCase();
  const t = await ev.getTicketDetail(env.DB, code);
  if (!t) return bad('Ticket not found', 404);
  const input = (await body(request)) || {};

  if (action === 'cancel') {
    if (t.status === 'used') return bad('This person has already checked in. Undo the check-in first if you really need to cancel.', 409);
    if (t.status === 'void') return bad('This ticket is already cancelled.', 409);
    const reason = String(input.reason ?? '').trim().slice(0, 200);
    await ev.voidTicket(env.DB, code, reason || null, now);
    await ev.logAdmin(env.DB, 'ticket.cancel', code, `${t.holder_name}${reason ? ': ' + reason : ''}`, now);
    let notice = null;
    if (input.notify) {
      const r = await sendNoticeEmail(env, fetchFn, {
        to: { email: t.buyer_email, name: t.buyer_name }, subject: `Ticket cancelled: ${t.title}`,
        heading: 'Your ticket was cancelled', eventTitle: t.title,
        body: `The ticket for ${t.holder_name} (${t.code}) has been cancelled and will no longer work at the entry.${reason ? `\n\nReason: ${reason}` : ''}\n\nIf you paid online and expect a refund, we will process it separately. Reply on Instagram if you have questions.`,
      });
      notice = r.status;
    }
    return json({ ok: true, status: 'void', notice });
  }

  if (action === 'restore') {
    if (!(await ev.restoreTicket(env.DB, code))) return bad('Only a cancelled ticket can be restored.', 409);
    await ev.logAdmin(env.DB, 'ticket.restore', code, t.holder_name, now);
    return json({ ok: true, status: 'valid' });
  }

  if (action === 'checkin') {
    // Manual check-in: the phone died, the QR will not load, or the person is on the list.
    if (t.status === 'void') return bad('This ticket is cancelled.', 409);
    if (!(await ev.useTicket(env.DB, code, null, now))) return bad('Already checked in.', 409);
    await ev.logAdmin(env.DB, 'ticket.checkin', code, `${t.holder_name} (by hand)`, now);
    return json({ ok: true, status: 'used', checked_in_at: now });
  }

  if (action === 'undo-checkin') {
    if (!(await ev.undoCheckIn(env.DB, code))) return bad('This ticket is not checked in.', 409);
    await ev.logAdmin(env.DB, 'ticket.undo-checkin', code, t.holder_name, now);
    return json({ ok: true, status: 'valid' });
  }

  // rename
  const name = String(input.holder_name ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 80 || /[\u0000-\u001f]/.test(name)) return bad('Enter a name of 2 to 80 letters.', 400, { fields: { holder_name: 'Invalid name' } });
  await ev.renameTicket(env.DB, code, name);
  await ev.logAdmin(env.DB, 'ticket.rename', code, `${t.holder_name} -> ${name}`, now);
  return json({ ok: true, holder_name: name });
}

/* ─────────────────────── one order: fix the email, rescue a missing payment ─────────────────────── */

export async function handleAdminOrderUpdate({ request, env, params, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const order = await ev.getOrder(env.DB, String(params.id || ''));
  if (!order) return bad('Order not found', 404);
  const input = (await body(request)) || {};

  const check = validateMember({ name: input.buyer_name ?? order.buyer_name, email: input.buyer_email ?? order.buyer_email, phone: order.buyer_phone });
  if (!check.ok) return bad('Please check the details', 400, { fields: check.errors });
  await ev.updateOrderBuyer(env.DB, order.id, { name: check.value.name, email: check.value.email }, now);
  await ev.logAdmin(env.DB, 'order.update', order.id, `${order.buyer_email} -> ${check.value.email}`, now);
  return json({ ok: true, buyer_name: check.value.name, buyer_email: check.value.email });
}

/** "The customer says they paid but never got a ticket": ask Razorpay, and issue the ticket if it is true. */
export async function handleAdminReconcile({ request, env, params, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const order = await ev.getOrder(env.DB, String(params.id || ''));
  if (!order) return bad('Order not found', 404);
  if (order.status === 'paid') return json({ ok: true, paid: true, already: true });

  let list;
  try { list = await rzpApi.fetchOrderPayments(env, fetchFn, order.id); } catch (err) {
    return bad('Could not ask Razorpay right now. Try again in a minute.', 500, { detail: String(err.message).slice(0, 200) });
  }
  const payments = list.items || [];
  const captured = payments.find((p) => p.status === 'captured');
  if (!captured) return json({ ok: true, paid: false, payments: payments.map((p) => p.status) });

  const done = await fulfillOrder({ env, orderId: order.id, paymentId: captured.id, now, fetchFn });
  await ev.logAdmin(env.DB, 'order.reconcile', order.id, `payment ${captured.id} confirmed, ${done.tickets.length} ticket(s) issued`, now);
  return json({ ok: true, paid: true, tickets: done.tickets.length, email: done.email });
}

export async function handleAdminStuckOrders({ request, env, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  return json({ orders: await ev.stuckOrders(env.DB, now) });
}

/* ─────────────────────────────── many orders: resend emails ─────────────────────────────── */

export async function handleAdminBulkResend({ request, env, fetchFn = fetch, sleep = sleepMs, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const input = await body(request);
  const ids = Array.isArray(input?.order_ids) ? [...new Set(input.order_ids.map(String))] : null;
  if (!ids || !ids.length || ids.length > 100) return bad('Choose 1 to 100 orders.');

  // Free email plans allow only a couple of sends per second, so go one at a time.
  const delay = Number(env.EMAIL_DELAY_MS ?? 600);
  const results = [];
  for (const [i, id] of ids.entries()) {
    if (i > 0 && delay > 0) await sleep(delay);
    const r = await resendTicketEmail({ env, orderId: id, now, fetchFn });
    results.push(r.found ? { order_id: id, email: r.email, error: r.error ?? null } : { order_id: id, email: 'not_found', error: 'Paid order not found' });
  }
  const sent = results.filter((r) => r.email === 'sent').length;
  await ev.logAdmin(env.DB, 'email.resend', `${ids.length} order(s)`, `${sent} sent, ${ids.length - sent} not sent`, now);
  return json({ ok: sent === ids.length, sent, failed: ids.length - sent, results });
}

/* ───────────────────────── add a ticket by hand (cash, volunteers, sponsors) ───────────────────────── */

export async function handleAdminManualTicket({ request, env, params, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const e = await ev.getEvent(env.DB, String(params.slug || ''));
  if (!e) return bad('Event not found', 404);
  const input = await body(request);
  if (!input) return bad('Invalid request');

  const who = validateMember(input);
  if (!who.ok) return bad('Please check the details', 400, { fields: who.errors });
  const basket = buildBasket(e, input, 20);
  if (basket.error) return bad(basket.error, 400, { fields: { quantity: basket.field } });

  const payment = input.payment === 'cash' ? 'cash' : (input.payment === 'comp' ? 'comp' : null);
  if (!payment) return bad('Choose "Paid in cash/UPI" or "Complimentary".', 400, { fields: { payment: 'Required' } });
  const gross = basket.items.reduce((n, i) => n + i.qty * i.price, 0);
  const note = String(input.note ?? '').trim().slice(0, 200);
  const sendEmail = input.send_email !== false;

  const order = {
    id: randomId('manual_'), event_slug: e.slug, buyer_name: who.value.name, buyer_email: who.value.email, buyer_phone: who.value.phone,
    quantity: basket.quantity, amount: payment === 'cash' ? gross : 0, member_free: false, items: JSON.stringify(basket.items),
    source: 'manual', note: note || (payment === 'comp' ? 'Complimentary' : 'Paid offline'), email_status: sendEmail ? 'pending' : 'none',
  };
  await ev.insertOrder(env.DB, order, now);
  const done = await fulfillOrder({ env, orderId: order.id, paymentId: payment === 'cash' ? 'manual-cash' : 'manual-comp', now, fetchFn });
  await ev.logAdmin(env.DB, 'ticket.manual', order.id, `${who.value.name} x${basket.quantity} (${payment})${note ? ': ' + note : ''}`, now);
  return json({ ok: true, order_id: order.id, email: done.email, tickets: done.tickets.map((t) => ({ code: t.code, seq: t.seq, type: t.type_name })) }, 201);
}

/* ─────────────────────── announcement: rain, new start time, venue change ─────────────────────── */

export async function handleAdminMessage({ request, env, params, fetchFn = fetch, sleep = sleepMs, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const e = await ev.getEvent(env.DB, String(params.slug || ''));
  if (!e) return bad('Event not found', 404);
  const input = await body(request);
  if (!input) return bad('Invalid request');

  // A subject is one line, and neither field may carry control characters.
  const subject = String(input.subject ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  const message = String(input.message ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (subject.length < 3 || subject.length > 120) return bad('Subject must be 3 to 120 letters.', 400, { fields: { subject: 'Invalid' } });
  if (message.length < 3 || message.length > 5000) return bad('Message must be 3 to 5000 letters.', 400, { fields: { message: 'Invalid' } });
  const ids = Array.isArray(input.order_ids) ? input.order_ids.map(String) : null;

  const buyers = await ev.buyersForMessage(env.DB, e.slug, ids);
  if (!buyers.length) return bad('There is nobody to send this to.', 409);
  if (buyers.length > 200) return bad('Too many people for one send. Choose fewer.', 400);

  const delay = Number(env.EMAIL_DELAY_MS ?? 600);
  const results = [];
  for (const [i, b] of buyers.entries()) {
    if (i > 0 && delay > 0) await sleep(delay);
    const r = await sendNoticeEmail(env, fetchFn, { to: { email: b.buyer_email, name: b.buyer_name }, subject, heading: subject, body: message, eventTitle: e.title });
    results.push({ order_id: b.id, email: r.status, error: r.error ?? null });
  }
  const sent = results.filter((r) => r.email === 'sent').length;
  await ev.logAdmin(env.DB, 'email.message', e.slug, `"${subject}" to ${buyers.length}: ${sent} sent`, now);
  return json({ ok: sent === buyers.length, sent, failed: buyers.length - sent, results });
}

export async function handleAdminLog({ request, env }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  return json({ log: await ev.listLog(env.DB) });
}
