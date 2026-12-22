import * as ev from './db.js';
import { sendTicketEmail } from '../email/messages.js';
import { newTicketCode } from '../shared/util.js';
import { notifyOwner, instantAlertsOn, bookingAlert, ownerAddress } from '../email/owner.js';

/**
 * Turn a paid order into tickets and email them. Called from the browser (after checkout)
 * AND from the Razorpay webhook; whichever arrives first does the work and the other is a no-op.
 */
export async function fulfillOrder({ env, orderId, paymentId, now, fetchFn }) {
  const order = await ev.getOrder(env.DB, orderId);
  if (!order) return { found: false };

  const codes = Array.from({ length: order.quantity }, () => newTicketCode());
  const first = await ev.markPaidAndIssueTickets(env.DB, order, paymentId, codes, ticketTypeNames(order), now);   // true only for the call that marked it paid

  // Count the coupon redemption once, only now that the order is really paid (never on an abandoned checkout).
  if (first && order.coupon_code) {
    try { await ev.redeemCoupon(env.DB, order.event_slug, order.coupon_code, now); } catch (err) { console.error('coupon redeem failed:', err.message); }
  }

  const tickets = await ev.ticketsForOrder(env.DB, orderId);

  // Exactly one caller wins the right to send; a failed/skipped email can be retried later.
  let email = 'already_handled';
  if (await ev.claimEmailSend(env.DB, orderId, now)) {
    const event = await ev.getEvent(env.DB, order.event_slug);
    const result = await sendTicketEmail(env, fetchFn, { event, order, tickets });
    await ev.setEmailResult(env.DB, orderId, result.status, result.error, now);
    email = result.status;
  }

  // Tell the owner about the booking exactly once (not for tickets an admin added by hand).
  if (first && order.source === 'online' && instantAlertsOn(env) && ownerAddress(env)) {   // only real online bookings alert the owner (not manual/Playo imports)
    try {
      const event = await ev.getEvent(env.DB, order.event_slug);
      const stats = await ev.eventStats(env.DB, order.event_slug);
      await notifyOwner(env, fetchFn, bookingAlert({ order: { ...order, payment_id: paymentId }, event, stats }));
    } catch (err) { console.error('owner alert failed:', err.message); }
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
