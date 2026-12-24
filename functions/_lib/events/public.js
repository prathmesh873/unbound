import { json, readJson, SECURITY_HEADERS } from '../shared/http.js';
import { rateLimit, tooMany, timingSafeEqual } from '../shared/security.js';
import { validateMember } from '../shared/validate.js';
import { nowSeconds, cleanEnv, randomId, cleanTicketCode } from '../shared/util.js';
import * as rzpApi from '../razorpay/api.js';
import * as rzpSig from '../razorpay/signatures.js';
import * as ev from './db.js';
import * as db from '../membership/db.js';
import { coversRun } from '../membership/tracking.js';
import { normalizeCode, couponDiscount, couponUsable } from './coupons.js';
import { fulfillOrder } from './tickets.js';
import { qrPng } from './qr.js';
import { publicEvent } from './views.js';
import { buildBasket } from './basket.js';
import { convenienceFee } from './fees.js';

// What buyers see and do: browse runs, check out, confirm payment, open a ticket.

const ordersConfigured = (env) => !!(env.DB && env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);

const bad = (error, status = 400, extra = {}) => json({ error, ...extra }, status);

export async function handleEventsList({ env, now = nowSeconds() }) {
  const events = await ev.listPublishedEvents(env.DB, now);
  return json({ events: await Promise.all(events.map((e) => publicEvent(env, e, now))) });
}

export async function handleEventGet({ env, params, now = nowSeconds() }) {
  const e = await ev.getEvent(env.DB, String(params.slug || ''));
  if (!e || e.status === 'draft') return bad('Event not found', 404);
  return json({ event: await publicEvent(env, e, now) });
}

export async function handleCheckout({ request, env, params, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!ordersConfigured(env)) return bad('Ticket sales are not available right now.', 503);
  const limited = await rateLimit(env.DB, 'checkout', request, 60, 600, now);   // generous: a whole venue can share one Wi-Fi address
  if (!limited.allowed) return tooMany(limited.retryAfter);

  let body;
  try { body = await readJson(request); } catch { return bad('Invalid request'); }

  const e = await ev.getEvent(env.DB, String(params.slug || ''));
  if (!e || e.status === 'draft') return bad('Event not found', 404);
  if (e.status === 'closed' || now >= e.starts_at) return bad('Registration for this run is closed.', 409, { code: 'CLOSED' });

  const parsed = validateMember(body);
  if (!parsed.ok) return bad('Please check your details', 400, { fields: parsed.errors });
  const { name, email, phone } = parsed.value;

  const basket = buildBasket(e, body, e.max_per_order, now);
  if (basket.error) return bad(basket.error, 400, { fields: { quantity: basket.field } });
  const { items, quantity } = basket;

  // Stop one number from parking every seat: unpaid payments hold seats for 15 minutes.
  if ((await ev.openOrdersForPhone(env.DB, e.slug, phone, now)) >= 3) {
    return bad('You already have payments in progress for this run. Finish one, or try again in 15 minutes.', 429, { code: 'TOO_MANY_OPEN' });
  }

  if (e.capacity > 0) {
    const remaining = Math.max(0, e.capacity - (await ev.seatsTaken(env.DB, e.slug, now)));
    if (quantity > remaining) {
      return bad(remaining === 0 ? 'Sold out.' : `Only ${remaining} spot${remaining === 1 ? '' : 's'} left.`, 409, { code: 'SOLD_OUT', remaining });
    }
  }

  // An active ₹599 member gets one free ticket per run (for themself).
  const memberRow = await db.findMemberByPhone(env.DB, phone);
  const isMember = !!memberRow && coversRun(memberRow, now, e.starts_at);   // paid period must cover the run's date
  const memberFree = isMember && !(await ev.memberFreeTaken(env.DB, e.slug, phone, now));

  const gross = items.reduce((sum, i) => sum + i.qty * i.price, 0);

  // A discount coupon, if the buyer typed a valid one. Checked again here so the amount we charge
  // is the server's, never the browser's; usage caps are honoured at the moment of checkout.
  let couponCode = null;
  let couponOff = 0;
  if (body.coupon !== undefined && String(body.coupon).trim() !== '') {
    const coupon = await ev.getCoupon(env.DB, e.slug, normalizeCode(body.coupon));
    if (!couponUsable(coupon)) return bad('That coupon is not valid for this run.', 400, { code: 'BAD_COUPON', fields: { coupon: 'Not a valid coupon' } });
    couponCode = coupon.code;
    couponOff = couponDiscount(coupon, gross);
  }

  const base = Math.max(0, gross - couponOff - (memberFree ? items[0].price : 0));   // the member's own ticket is the cheapest one chosen
  const fee = convenienceFee(e, base);                                                // some runs add a % fee on what is payable
  const amount = base + fee;
  const order = {
    event_slug: e.slug, buyer_name: name, buyer_email: email, buyer_phone: phone, quantity, amount,
    member_free: memberFree, items: JSON.stringify(items), claim_token: randomId('', 32),
    coupon_code: couponCode, coupon_discount: couponOff,
    // A share link can carry its own tag (…/run?e=slug&ref=college-fest) so the people who book
    // through it stand out in the attendee list. Normal checkouts stay 'general'.
    tag: ev.campaignTag(body.ref) ?? undefined,
  };

  // Nothing to pay (free run, or the member's own ticket): issue tickets straight away.
  if (amount === 0) {
    order.id = randomId('free_');
    await ev.insertOrder(env.DB, order, now);
    const done = await fulfillOrder({ env, orderId: order.id, paymentId: null, now, fetchFn });
    return json({ free: true, order_id: order.id, member: memberFree, coupon: couponCode, discount: couponOff, email: done.email, tickets: done.tickets.map((t) => ({ code: t.code, seq: t.seq })) });
  }

  let created;
  try {
    created = await rzpApi.createOrder(env, fetchFn, { amount, receipt: randomId('ub_', 10), notes: { event: e.slug, phone } });
  } catch (err) {
    console.error('razorpay create order failed:', err.message);
    // 500 not 502: Cloudflare replaces 502/504 bodies with its own generic page. The reason stays in our logs, not the response.
    return bad('Could not start the payment. Please try again.', 500);
  }

  order.id = created.id;
  await ev.insertOrder(env.DB, order, now);
  return json({
    order_id: created.id, claim: order.claim_token, amount, currency: 'INR', key_id: env.RAZORPAY_KEY_ID, member: memberFree,
    coupon: couponCode, discount: couponOff, fee, event_title: e.title, prefill: { name, email, contact: `+91${phone}` },
  });
}

/**
 * "Does this coupon work, and how much off?" — a no-side-effect preview so the buyer sees the
 * discount before paying. The amount actually charged is always recomputed at checkout.
 */
export async function handleCouponPreview({ request, env, params, now = nowSeconds() }) {
  const limited = await rateLimit(env.DB, 'coupon', request, 60, 600, now);
  if (!limited.allowed) return tooMany(limited.retryAfter);

  let body;
  try { body = await readJson(request); } catch { return bad('Invalid request'); }

  const e = await ev.getEvent(env.DB, String(params.slug || ''));
  if (!e || e.status === 'draft') return bad('Event not found', 404);

  const code = normalizeCode(body.coupon);
  if (!code) return bad('Enter a coupon code');

  const coupon = await ev.getCoupon(env.DB, e.slug, code);
  if (!couponUsable(coupon)) return json({ valid: false });

  const basket = buildBasket(e, body, e.max_per_order, now);
  const gross = basket.error ? 0 : basket.items.reduce((sum, i) => sum + i.qty * i.price, 0);
  const discount = couponDiscount(coupon, gross);
  return json({ valid: true, code: coupon.code, label: coupon.label, kind: coupon.kind, value: coupon.value, discount, discount_rupees: discount / 100 });
}

export async function handleOrderVerify({ request, env, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!ordersConfigured(env)) return bad('Ticket sales are not available right now.', 503);
  const limited = await rateLimit(env.DB, 'verify', request, 120, 600, now);
  if (!limited.allowed) return tooMany(limited.retryAfter);

  let body;
  try { body = await readJson(request); } catch { return bad('Invalid request'); }

  const orderId = body.razorpay_order_id;
  const paymentId = body.razorpay_payment_id;
  const valid = await rzpSig.verifyOrderSignature(env.RAZORPAY_KEY_SECRET, { orderId, paymentId, signature: body.razorpay_signature });
  if (!valid) return bad('Payment verification failed');

  const done = await fulfillOrder({ env, orderId, paymentId, now, fetchFn });
  if (!done.found) return bad('Unknown order', 404);
  return json({ ok: true, email: done.email, tickets: done.tickets.map((t) => ({ code: t.code, seq: t.seq })) });
}

export async function handleTicketGet({ request, env, params, now = nowSeconds() }) {
  const limited = await rateLimit(env.DB, 'ticket', request, 300, 600, now);
  if (!limited.allowed) return tooMany(limited.retryAfter);
  const code = cleanTicketCode(params.code);
  const t = code && (await ev.getTicketDetail(env.DB, code));
  if (!t) return bad('Ticket not found', 404);
  return json({
    code: t.code, seq: t.seq, quantity: t.quantity, status: t.status, holder_name: t.holder_name, ticket_type: t.type_name, checked_in_at: t.checked_in_at,
    event: { title: t.title, starts_at: t.starts_at, image_url: t.image_url, location_name: t.location_name,
      location_address: t.location_address, map_url: t.map_url },
  });
}

export async function handleTicketQr({ request, env, params, now = nowSeconds() }) {
  const limited = await rateLimit(env.DB, 'ticket', request, 300, 600, now);
  if (!limited.allowed) return tooMany(limited.retryAfter);
  const code = cleanTicketCode(String(params.code || '').replace(/\.png$/i, ''));
  const t = code && (await ev.getTicketDetail(env.DB, code));
  if (!t) return new Response('Not found', { status: 404 });
  return new Response(await qrPng(code), {
    headers: { 'content-type': 'image/png', ...SECURITY_HEADERS, 'cache-control': 'private, max-age=86400' },
  });
}

/**
 * "Did my payment go through?" for a buyer whose page reloaded or whose browser closed mid-payment
 * (common on phones when the UPI app takes over and then hands back). The buyer's browser holds a
 * secret claim code from checkout; without it nobody can read an order, however they guess.
 */
export async function handleOrderStatus({ request, env, now = nowSeconds() }) {
  const limited = await rateLimit(env.DB, 'orderstatus', request, 300, 600, now);
  if (!limited.allowed) return tooMany(limited.retryAfter);

  const params = new URL(request.url).searchParams;
  const id = params.get('order_id') || '';
  const claim = params.get('claim') || '';
  if (!/^(order|free|manual)_[A-Za-z0-9]{6,40}$/.test(id) || !/^[a-z0-9]{32}$/.test(claim)) return bad('Not found', 404);

  const order = await ev.getOrder(env.DB, id);
  if (!order || !order.claim_token || !timingSafeEqual(order.claim_token, claim)) return bad('Not found', 404);
  if (order.status !== 'paid') return json({ status: 'pending' });
  const tickets = await ev.ticketsForOrder(env.DB, id);
  return json({ status: 'paid', email: order.email_status, tickets: tickets.map((t) => ({ code: t.code, seq: t.seq })) });
}
