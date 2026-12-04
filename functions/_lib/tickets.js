import * as ev from './events_db.js';
import { sendTicketEmail } from './email.js';
import { newTicketCode } from './util.js';

/**
 * Turn a paid order into tickets and email them. Called from the browser (after checkout)
 * AND from the Razorpay webhook; whichever arrives first does the work and the other is a no-op.
 */
export async function fulfillOrder({ env, orderId, paymentId, now, fetchFn }) {
  const order = await ev.getOrder(env.DB, orderId);
  if (!order) return { found: false };

  const codes = Array.from({ length: order.quantity }, () => newTicketCode());
  await ev.markPaidAndIssueTickets(env.DB, order, paymentId, codes, ticketTypeNames(order), now);

  const tickets = await ev.ticketsForOrder(env.DB, orderId);

  // Exactly one caller wins the right to send; a failed/skipped email can be retried later.
  let email = 'already_handled';
  if (await ev.claimEmailSend(env.DB, orderId, now)) {
    const event = await ev.getEvent(env.DB, order.event_slug);
    const result = await sendTicketEmail(env, fetchFn, { event, order, tickets });
    await ev.setEmailResult(env.DB, orderId, result.status, result.error, now);
    email = result.status;
  }
  return { found: true, order, tickets, email };
}

/** Admin "resend": same email again for an order that is already paid. */
export async function resendTicketEmail({ env, orderId, now, fetchFn }) {
  const order = await ev.getOrder(env.DB, orderId);
  if (!order || order.status !== 'paid') return { found: false };
  // Never email a QR that no longer works: leave cancelled tickets out.
  const tickets = (await ev.ticketsForOrder(env.DB, orderId)).filter((t) => t.status !== 'void');
  if (!tickets.length) return { found: true, email: 'skipped', error: 'All tickets in this order are cancelled' };
  const event = await ev.getEvent(env.DB, order.event_slug);
  const result = await sendTicketEmail(env, fetchFn, { event, order, tickets });
  await ev.setEmailResult(env.DB, orderId, result.status, result.error, now);
  return { found: true, email: result.status, error: result.error };
}

/** Cheapest first, so ticket #1 (the one a member gets free) is always the cheapest type bought. */
function ticketTypeNames(order) {
  let items = [];
  try { items = JSON.parse(order.items || '[]'); } catch { items = []; }
  return items.flatMap((i) => Array(i.qty).fill(i.name));
}
