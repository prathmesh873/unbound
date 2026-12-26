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

const TICKET_ACTIONS = ['cancel', 'restore', 'checkin', 'undo-checkin', 'rename', 'delete'];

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

  if (action === 'delete') {
    const res = await ev.deleteTicket(env.DB, code);
    if (!res.deleted) return bad('Ticket not found', 404);
    await ev.logAdmin(env.DB, 'ticket.delete', code, `${t.holder_name}${res.orderDeleted ? ' (order removed)' : ''}`, now);
    return json({ ok: true, deleted: true, order_removed: res.orderDeleted });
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

  const check = validateMember({ name: input.buyer_name ?? order.buyer_name, email: input.buyer_email ?? order.buyer_email, phone: input.buyer_phone ?? order.buyer_phone });
  if (!check.ok) return bad('Please check the details', 400, { fields: check.errors });
  await ev.updateOrderBuyer(env.DB, order.id, { name: check.value.name, email: check.value.email, phone: check.value.phone }, now);
  let tag = order.tag;
  if (input.tag !== undefined) {
    // Every tag is kept as it is given, so a volunteer stays a volunteer through an edit.
    tag = ev.normalizeTag(input.tag);
    await ev.setOrderTag(env.DB, order.id, tag, now);
    await ev.logAdmin(env.DB, 'order.tag', order.id, `${order.buyer_name} -> ${tag}`, now);
  }
  if (input.buyer_name !== undefined || input.buyer_email !== undefined || input.buyer_phone !== undefined) {
    await ev.logAdmin(env.DB, 'order.update', order.id, `${order.buyer_phone} -> ${check.value.phone}, ${order.buyer_email} -> ${check.value.email}`, now);
  }
  return json({ ok: true, buyer_name: check.value.name, buyer_email: check.value.email, buyer_phone: check.value.phone, tag });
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

/** Remove an abandoned "payment to check" order — never a paid one. */
export async function handleAdminDeleteOrder({ request, env, params, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const order = await ev.getOrder(env.DB, String(params.id || ''));
  if (!order) return bad('Order not found', 404);
  if (order.status === 'paid') return bad('This order is paid and has a ticket — manage it from the attendee list instead.', 409);
  const res = await ev.deleteCreatedOrder(env.DB, order.id);
  if (!res.deleted) return bad(res.reason === 'has_tickets' ? 'This order already has a ticket, so it was not removed.' : 'There is nothing to remove.', 409);
  await ev.logAdmin(env.DB, 'order.delete', order.id, `${order.buyer_name || '?'} (${order.buyer_phone || '?'}) unconfirmed attempt removed`, now);
  return json({ ok: true, deleted: true });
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
    tag: ev.normalizeTag(input.tag),
  };
  await ev.insertOrder(env.DB, order, now);
  const done = await fulfillOrder({ env, orderId: order.id, paymentId: payment === 'cash' ? 'manual-cash' : 'manual-comp', now, fetchFn });
  await ev.logAdmin(env.DB, 'ticket.manual', order.id, `${who.value.name} x${basket.quantity} (${payment})${note ? ': ' + note : ''}`, now);
  return json({ ok: true, order_id: order.id, email: done.email, tickets: done.tickets.map((t) => ({ code: t.code, seq: t.seq, type: t.type_name })) }, 201);
}

/* ───────────────────────── Playo import: bulk tickets for buyers who paid on Playo ───────────────────────── */

/** Create an UNBOUND QR ticket for each Playo buyer (paid elsewhere, so amount 0). Emails are held unless send=true. */
export async function handleAdminPlayoImport({ request, env, fetchFn = fetch, params, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const e = await ev.getEvent(env.DB, String(params.slug || ''));
  if (!e) return bad('Event not found', 404);
  const input = await body(request, 300000);                      // a list of up to 500 buyers
  if (!input || !Array.isArray(input.buyers)) return bad('Invalid request');
  if (input.buyers.length > 500) return bad('Import up to 500 buyers at a time.');

  const typeId = ev.effectiveTypes(e)[0].id;
  const send = input.send === true;
  const tag = input.tag === 'influencer' ? 'influencer' : 'general';
  const seen = new Set(await ev.playoPhones(env.DB, e.slug));      // don't double-issue if re-imported
  const out = { imported: 0, skipped: 0, failed: 0, errors: [] };

  for (const raw of input.buyers) {
    // Playo often sends only email + phone; fall back to the email's name part so the ticket has a holder.
    let name = String(raw && raw.name != null ? raw.name : '').trim();
    const email = String(raw && raw.email != null ? raw.email : '').trim();
    if (name.length < 2 && email.includes('@')) name = email.split('@')[0].slice(0, 80);
    const who = validateMember({ name, email, phone: raw && raw.phone });
    if (!who.ok) { out.failed++; if (out.errors.length < 20) out.errors.push({ email: email || null, phone: (raw && raw.phone) || null, why: Object.values(who.errors).join('; ') }); continue; }
    if (seen.has(who.value.phone)) { out.skipped++; continue; }

    const qty = Math.max(1, Math.min(20, Number(raw && raw.quantity) || 1));
    const basket = buildBasket(e, { items: [{ id: typeId, quantity: qty }] }, 20, now);
    if (basket.error) { out.failed++; continue; }
    const order = {
      id: randomId('playo_'), event_slug: e.slug, buyer_name: who.value.name, buyer_email: who.value.email, buyer_phone: who.value.phone,
      quantity: basket.quantity, amount: 0, member_free: false, items: JSON.stringify(basket.items),
      source: 'playo', note: 'Imported from Playo', email_status: send ? 'pending' : 'none', tag,
    };
    try {
      await ev.insertOrder(env.DB, order, now);
      await fulfillOrder({ env, orderId: order.id, paymentId: 'playo', now, fetchFn });  // issues QR tickets; emails only if email_status is 'pending'
      seen.add(who.value.phone); out.imported++;
    } catch { out.failed++; }
  }
  await ev.logAdmin(env.DB, 'playo.import', e.slug, `${out.imported} imported, ${out.skipped} skipped, ${out.failed} failed${send ? ', emailed' : ''}`, now);
  return json({ ok: true, ...out });
}

/** Send the QR ticket email to every imported Playo buyer who hasn't been emailed yet. */
export async function handleAdminPlayoSend({ request, env, fetchFn = fetch, params, now = nowSeconds(), sleep = sleepMs }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const e = await ev.getEvent(env.DB, String(params.slug || ''));
  if (!e) return bad('Event not found', 404);
  const ids = await ev.playoOrdersToEmail(env.DB, e.slug);
  let sent = 0;
  for (let i = 0; i < ids.length; i++) {
    if (i > 0) await sleep(120);                                  // gentle on the email API
    const r = await resendTicketEmail({ env, orderId: ids[i], now, fetchFn });
    if (r.email === 'sent') sent += 1;
  }
  await ev.logAdmin(env.DB, 'playo.send', e.slug, `${sent}/${ids.length} ticket emails sent`, now);
  return json({ ok: sent === ids.length, sent, total: ids.length, failed: ids.length - sent });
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
