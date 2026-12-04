import {
  json, readJson, validateMember, normalizePhone, nowSeconds, cleanEnv, csvCell, randomId, TICKET_CODE_PATTERN,
} from './util.js';
import * as rzp from './razorpay.js';
import * as ev from './events_db.js';
import * as db from './db.js';
import { hasAccess } from './membership.js';
import { fulfillOrder, resendTicketEmail } from './tickets.js';
import { qrPng } from './qr.js';
import { isAdmin } from './handlers.js';

const ordersConfigured = (env) => !!(env.DB && env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
const bad = (error, status = 400, extra = {}) => json({ error, ...extra }, status);

/* ──────────────────────────── event validation (admin input) ──────────────────────────── */

const SLUG = /^[a-z0-9][a-z0-9-]{2,59}$/;
const STATUSES = ['draft', 'published', 'closed'];

function parseStart(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value);
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value); // admin page sends e.g. 2026-12-13T05:30:00+05:30
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return null;
}

/** Merge admin input over an existing event (or defaults) and validate the result. */
export function validateEvent(input, base = {}) {
  const errors = {};
  const pick = (k) => (k in input ? input[k] : base[k]);
  const text = (k, max, { required = false } = {}) => {
    const v = pick(k);
    const s = v === undefined || v === null ? '' : String(v).trim();
    if (required && !s) errors[k] = 'Required';
    if (s.length > max) errors[k] = `Too long (max ${max})`;
    return s;
  };

  const slug = base.slug || String(input.slug ?? '').trim().toLowerCase();
  if (!SLUG.test(slug)) errors.slug = 'Use 3-60 lowercase letters, numbers and dashes';

  const title = text('title', 120, { required: true });
  if (title && title.length < 3) errors.title = 'Too short';
  const description = text('description', 4000);
  const location_name = text('location_name', 120);
  const location_address = text('location_address', 300);

  const image = text('image_url', 500);
  if (image && !/^(https:\/\/|\/)/.test(image)) errors.image_url = 'Use an https:// link or a path starting with /';
  const map = text('map_url', 500);
  if (map && !/^https:\/\//.test(map)) errors.map_url = 'Use an https:// link';

  let starts_at = 'starts_at' in input ? parseStart(input.starts_at) : base.starts_at;
  if (!Number.isInteger(starts_at) || starts_at < 1_000_000_000) errors.starts_at = 'Enter a valid date and time';

  // Admin works in rupees; we store paise.
  let price = base.price ?? 0;
  if ('price_rupees' in input) {
    const rupees = Number(input.price_rupees);
    if (!Number.isFinite(rupees) || rupees < 0 || rupees > 50000) errors.price_rupees = 'Enter 0 to 50000';
    else price = Math.round(rupees * 100);
  }

  const int = (k, def, min, max) => {
    const v = k in input ? Number(input[k]) : (base[k] ?? def);
    if (!Number.isInteger(v) || v < min || v > max) { errors[k] = `Enter a whole number from ${min} to ${max}`; return def; }
    return v;
  };
  const capacity = int('capacity', 0, 0, 5000);
  const max_per_order = int('max_per_order', 4, 1, 10);

  const status = 'status' in input ? input.status : (base.status ?? 'draft');
  if (!STATUSES.includes(status)) errors.status = 'Must be draft, published or closed';

  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: { slug, title, description, image_url: image || null, location_name, location_address,
      map_url: map || null, starts_at, price, capacity, max_per_order, status },
  };
}

/* ───────────────────────────────────── public views ───────────────────────────────────── */

async function publicEvent(env, e, now) {
  const taken = await ev.seatsTaken(env.DB, e.slug, now);
  const remaining = e.capacity > 0 ? Math.max(0, e.capacity - taken) : null;
  return {
    slug: e.slug, title: e.title, description: e.description, image_url: e.image_url,
    location_name: e.location_name,            // exact address and map link stay private until purchase
    starts_at: e.starts_at, price: e.price, price_rupees: e.price / 100,
    max_per_order: e.max_per_order, remaining, sold_out: remaining === 0,
    on_sale: e.status === 'published' && now < e.starts_at && remaining !== 0,
  };
}

export async function handleEventsList({ env, now = nowSeconds() }) {
  const events = await ev.listPublishedEvents(env.DB, now);
  return json({ events: await Promise.all(events.map((e) => publicEvent(env, e, now))) });
}

export async function handleEventGet({ env, params, now = nowSeconds() }) {
  const e = await ev.getEvent(env.DB, String(params.slug || ''));
  if (!e || e.status === 'draft') return bad('Event not found', 404);
  return json({ event: await publicEvent(env, e, now) });
}

/* ─────────────────────────────────────── checkout ─────────────────────────────────────── */

export async function handleCheckout({ request, env, params, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!ordersConfigured(env)) return bad('Ticket sales are not available right now.', 503);

  let body;
  try { body = await readJson(request); } catch { return bad('Invalid request'); }

  const e = await ev.getEvent(env.DB, String(params.slug || ''));
  if (!e || e.status === 'draft') return bad('Event not found', 404);
  if (e.status === 'closed' || now >= e.starts_at) return bad('Registration for this run is closed.', 409, { code: 'CLOSED' });

  const parsed = validateMember(body);
  if (!parsed.ok) return bad('Please check your details', 400, { fields: parsed.errors });
  const { name, email, phone } = parsed.value;

  const quantity = Number(body.quantity ?? 1);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > e.max_per_order) {
    return bad(`You can book 1 to ${e.max_per_order} tickets at a time.`, 400, { fields: { quantity: `Choose 1 to ${e.max_per_order}` } });
  }

  if (e.capacity > 0) {
    const remaining = Math.max(0, e.capacity - (await ev.seatsTaken(env.DB, e.slug, now)));
    if (quantity > remaining) {
      return bad(remaining === 0 ? 'Sold out.' : `Only ${remaining} spot${remaining === 1 ? '' : 's'} left.`, 409, { code: 'SOLD_OUT', remaining });
    }
  }

  // An active ₹599 member gets one free ticket per run (for themself).
  const memberRow = await db.findMemberByPhone(env.DB, phone);
  const isMember = !!memberRow && hasAccess(memberRow.access_until, now);
  const memberFree = isMember && !(await ev.memberFreeTaken(env.DB, e.slug, phone, now));

  const payable = quantity - (memberFree ? 1 : 0);
  const amount = payable * e.price;
  const order = { event_slug: e.slug, buyer_name: name, buyer_email: email, buyer_phone: phone, quantity, amount, member_free: memberFree };

  // Nothing to pay (free run, or the member's own ticket): issue tickets straight away.
  if (amount === 0) {
    order.id = randomId('free_');
    await ev.insertOrder(env.DB, order, now);
    const done = await fulfillOrder({ env, orderId: order.id, paymentId: null, now, fetchFn });
    return json({ free: true, order_id: order.id, member: memberFree, email: done.email, tickets: done.tickets.map((t) => ({ code: t.code, seq: t.seq })) });
  }

  let created;
  try {
    created = await rzp.createOrder(env, fetchFn, { amount, receipt: randomId('ub_', 10), notes: { event: e.slug, phone } });
  } catch (err) {
    console.error('razorpay create order failed:', err.message);
    // 500 not 502: Cloudflare replaces 502/504 bodies with its own generic page.
    return bad('Could not start the payment. Please try again.', 500, { detail: String(err.message).slice(0, 200) });
  }

  order.id = created.id;
  await ev.insertOrder(env.DB, order, now);
  return json({
    order_id: created.id, amount, currency: 'INR', key_id: env.RAZORPAY_KEY_ID, member: memberFree,
    event_title: e.title, prefill: { name, email, contact: `+91${phone}` },
  });
}

/* ─────────────────────────────── after payment: verify ─────────────────────────────── */

export async function handleOrderVerify({ request, env, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!ordersConfigured(env)) return bad('Ticket sales are not available right now.', 503);

  let body;
  try { body = await readJson(request); } catch { return bad('Invalid request'); }

  const orderId = body.razorpay_order_id;
  const paymentId = body.razorpay_payment_id;
  const valid = await rzp.verifyOrderSignature(env.RAZORPAY_KEY_SECRET, { orderId, paymentId, signature: body.razorpay_signature });
  if (!valid) return bad('Payment verification failed');

  const done = await fulfillOrder({ env, orderId, paymentId, now, fetchFn });
  if (!done.found) return bad('Unknown order', 404);
  return json({ ok: true, email: done.email, tickets: done.tickets.map((t) => ({ code: t.code, seq: t.seq })) });
}

/* ───────────────────────────── ticket page + QR (by secret code) ───────────────────────────── */

function cleanCode(raw) {
  const m = String(raw ?? '').toUpperCase().match(TICKET_CODE_PATTERN);
  return m ? m[0] : null;
}

export async function handleTicketGet({ env, params }) {
  const code = cleanCode(params.code);
  const t = code && (await ev.getTicketDetail(env.DB, code));
  if (!t) return bad('Ticket not found', 404);
  return json({
    code: t.code, seq: t.seq, quantity: t.quantity, status: t.status, holder_name: t.holder_name,
    event: { title: t.title, starts_at: t.starts_at, image_url: t.image_url, location_name: t.location_name,
      location_address: t.location_address, map_url: t.map_url },
  });
}

export async function handleTicketQr({ env, params }) {
  const code = cleanCode(String(params.code || '').replace(/\.png$/i, ''));
  const t = code && (await ev.getTicketDetail(env.DB, code));
  if (!t) return new Response('Not found', { status: 404 });
  return new Response(await qrPng(code), {
    headers: { 'content-type': 'image/png', 'cache-control': 'private, max-age=86400' },
  });
}

/* ─────────────────────────────────────── admin ─────────────────────────────────────── */

const unauthorized = () => json({ error: 'Unauthorized' }, 401);

export async function handleAdminEventsList({ request, env }) {
  env = cleanEnv(env);
  if (!isAdmin(request, env)) return unauthorized();
  const events = await ev.listAllEvents(env.DB);
  const withStats = await Promise.all(events.map(async (e) => ({ ...e, price_rupees: e.price / 100, stats: await ev.eventStats(env.DB, e.slug) })));
  return json({ events: withStats });
}

export async function handleAdminEventSave({ request, env, params, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!isAdmin(request, env)) return unauthorized();

  let body;
  try { body = await readJson(request, 20000); } catch { return bad('Invalid request'); }

  const creating = request.method === 'POST';
  const existing = creating ? null : await ev.getEvent(env.DB, String(params.slug || ''));
  if (!creating && !existing) return bad('Event not found', 404);

  const checked = validateEvent(body, existing || {});
  if (!checked.ok) return bad('Please check the highlighted fields', 400, { fields: checked.errors });

  if (creating) {
    if (await ev.getEvent(env.DB, checked.value.slug)) return bad('An event with this address already exists', 409, { fields: { slug: 'Already used' } });
    await ev.insertEvent(env.DB, checked.value, now);
  } else {
    await ev.updateEvent(env.DB, checked.value, now);
  }
  const saved = await ev.getEvent(env.DB, checked.value.slug);
  return json({ event: { ...saved, price_rupees: saved.price / 100 } }, creating ? 201 : 200);
}

export async function handleAdminAttendees({ request, env, params }) {
  env = cleanEnv(env);
  if (!isAdmin(request, env)) return unauthorized();
  const slug = String(params.slug || '');
  if (!(await ev.getEvent(env.DB, slug))) return bad('Event not found', 404);

  const rows = await ev.attendees(env.DB, slug);
  const url = new URL(request.url);
  if (url.searchParams.get('format') === 'csv') {
    const cols = ['code', 'holder_name', 'status', 'checked_in_at', 'buyer_name', 'buyer_phone', 'buyer_email', 'member_free', 'amount', 'email_status'];
    const lines = [cols.join(',')].concat(rows.map((r) => cols.map((c) => csvCell(c === 'checked_in_at' && r[c] ? new Date(r[c] * 1000).toISOString() : r[c])).join(',')));
    return new Response(lines.join('\n'), { headers: { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store' } });
  }
  return json({ stats: await ev.eventStats(env.DB, slug), attendees: rows });
}

export async function handleAdminResend({ request, env, params, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!isAdmin(request, env)) return unauthorized();
  const r = await resendTicketEmail({ env, orderId: String(params.id || ''), now, fetchFn });
  if (!r.found) return bad('Paid order not found', 404);
  return json({ ok: r.email === 'sent', email: r.email, error: r.error ?? null });
}

/**
 * Door scanner. One call per scan; the database guarantees a ticket can be checked in only once
 * even if two phones scan it at the same instant.
 */
export async function handleAdminScan({ request, env, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!isAdmin(request, env)) return unauthorized();

  let body;
  try { body = await readJson(request); } catch { return bad('Invalid request'); }

  const code = cleanCode(body.code);
  if (!code) return json({ result: 'invalid' });
  const eventSlug = typeof body.event_slug === 'string' && body.event_slug ? body.event_slug : null;

  const checkedIn = await ev.useTicket(env.DB, code, eventSlug, now);
  const t = await ev.getTicketDetail(env.DB, code);
  if (!t) return json({ result: 'invalid' });

  let result = 'ok';
  if (!checkedIn) {
    if (eventSlug && t.event_slug !== eventSlug) result = 'wrong_event';
    else if (t.status === 'used') result = 'already_used';
    else result = t.status; // 'void'
  }
  return json({
    result, holder_name: t.holder_name, seq: t.seq, quantity: t.quantity, member: !!t.member_free && t.seq === 1,
    event_title: t.title, checked_in_at: t.checked_in_at,
  });
}
