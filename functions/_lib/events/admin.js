import { json, readJson, SECURITY_HEADERS } from '../shared/http.js';
import { nowSeconds, cleanEnv, csvCell, cleanTicketCode } from '../shared/util.js';
import { requireAdmin } from '../shared/security.js';
import * as ev from './db.js';
import { validateEvent } from './validation.js';
import { validateCoupons, adminCouponView } from './coupons.js';
import { adminView } from './views.js';
import { resendTicketEmail } from './tickets.js';

// Admin: runs, attendee list, resending one email, and the door scanner.

const bad = (error, status = 400, extra = {}) => json({ error, ...extra }, status);

/** A run as the admin screens see it: event fields + its coupons (flat values shown in rupees). */
async function adminEventPayload(env, e) {
  const coupons = (await ev.listCoupons(env.DB, e.slug)).map(adminCouponView);
  return { ...adminView(e), coupons };
}


export async function handleAdminEventsList({ request, env }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const events = await ev.listAllEvents(env.DB);
  const withStats = await Promise.all(events.map(async (e) => ({ ...(await adminEventPayload(env, e)), stats: await ev.eventStats(env.DB, e.slug) })));
  return json({ events: withStats });
}

export async function handleAdminEventSave({ request, env, params, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  let body;
  // Larger cap than other endpoints: an uploaded banner rides along as a data: URL in image_url.
  try { body = await readJson(request, 2_000_000); } catch { return bad('Invalid request'); }

  const creating = request.method === 'POST';
  const existing = creating ? null : await ev.getEvent(env.DB, String(params.slug || ''));
  if (!creating && !existing) return bad('Event not found', 404);

  const checked = validateEvent(body, existing || {});
  const coupons = validateCoupons(body.coupons);
  if (!checked.ok || !coupons.ok) {
    const fields = { ...(checked.ok ? {} : checked.errors) };
    if (!coupons.ok) fields.coupons = coupons.error;
    return bad('Please check the highlighted fields', 400, { fields });
  }

  if (creating) {
    if (await ev.getEvent(env.DB, checked.value.slug)) return bad('An event with this address already exists', 409, { fields: { slug: 'Already used' } });
    await ev.insertEvent(env.DB, checked.value, now);
  } else {
    await ev.updateEvent(env.DB, checked.value, now);
  }
  if (coupons.value) await ev.syncCoupons(env.DB, checked.value.slug, coupons.value, now);

  const saved = await ev.getEvent(env.DB, checked.value.slug);
  return json({ event: await adminEventPayload(env, saved) }, creating ? 201 : 200);
}

export async function handleAdminAttendees({ request, env, params }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const slug = String(params.slug || '');
  if (!(await ev.getEvent(env.DB, slug))) return bad('Event not found', 404);

  const rows = await ev.attendees(env.DB, slug);
  const url = new URL(request.url);
  if (url.searchParams.get('format') === 'csv') {
    const cols = ['code', 'holder_name', 'type_name', 'status', 'tag', 'checked_in_at', 'buyer_name', 'buyer_phone', 'buyer_email', 'member_free', 'coupon_code', 'amount', 'email_status'];
    const lines = [cols.join(',')].concat(rows.map((r) => cols.map((c) => csvCell(c === 'checked_in_at' && r[c] ? new Date(r[c] * 1000).toISOString() : r[c])).join(',')));
    return new Response(lines.join('\n'), { headers: { 'content-type': 'text/csv; charset=utf-8', ...SECURITY_HEADERS } });
  }
  return json({ stats: await ev.eventStats(env.DB, slug), attendees: rows });
}

export async function handleAdminResend({ request, env, params, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const r = await resendTicketEmail({ env, orderId: String(params.id || ''), now, fetchFn });
  if (!r.found) return bad('Paid order not found', 404);
  return json({ ok: r.email === 'sent', email: r.email, error: r.error ?? null });
}

/**
 * Say yes or no to one person's coffee, over whatever their tag says.
 * `on` true gives them one even if their tag is on the no-coffee list, false refuses them
 * even if it is not, and null hands the decision back to the tag.
 */
export async function handleAdminCoffeeAllow({ request, env, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  let body;
  try { body = await readJson(request); } catch { return bad('Invalid request'); }

  const code = cleanTicketCode(body.code);
  if (!code) return bad('Not a ticket code', 404);
  const t = await ev.getTicketDetail(env.DB, code);
  if (!t) return bad('Ticket not found', 404);

  const on = body.on === null || body.on === undefined ? null : !!body.on;
  await ev.setTicketCoffeeOk(env.DB, code, on);
  await ev.logAdmin(env.DB, 'coffee.allow', code, `${t.holder_name} -> ${on === null ? 'by tag' : on ? 'yes' : 'no'}`, now);

  const noTags = await ev.coffeeNoTags(env.DB);
  return json({ ok: true, code, coffee_ok: on, eligible: ev.coffeeEligible({ ...t, coffee_ok: on === null ? null : (on ? 1 : 0) }, noTags) });
}

/** How the coffee is going: how many have gone, out of how many there are. */
export async function handleAdminCoffeeStats({ request, env }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  const slug = new URL(request.url).searchParams.get('event_slug') || '';
  const stock = await ev.coffeeStock(env.DB);
  const counts = slug ? await ev.coffeeCounts(env.DB, slug) : null;
  const taken = Number(counts?.taken ?? 0);
  return json({ taken, stock, left: stock ? Math.max(0, stock - taken) : null, tickets: Number(counts?.tickets ?? 0) });
}

/**
 * Coffee scanner. Same QR as the door scanner, but it spends the ticket's one free coffee
 * instead of checking anyone in. A second scan of the same QR can never hand out a second
 * coffee: see redeemCoffee for why. Order of verdicts matters — a cancelled ticket is
 * reported as cancelled even once the stock has run out.
 */
export async function handleAdminCoffee({ request, env, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  let body;
  try { body = await readJson(request); } catch { return bad('Invalid request'); }

  const code = cleanTicketCode(body.code);
  if (!code) return json({ result: 'invalid' });
  const eventSlug = typeof body.event_slug === 'string' && body.event_slug ? body.event_slug : null;

  const stock = await ev.coffeeStock(env.DB);
  const noTags = await ev.coffeeNoTags(env.DB);
  const given = await ev.redeemCoffee(env.DB, code, eventSlug, now, stock, noTags);
  const t = await ev.getTicketDetail(env.DB, code);
  if (!t) return json({ result: 'invalid' });

  let result = 'ok';
  if (!given) {
    if (eventSlug && t.event_slug !== eventSlug) result = 'wrong_event';
    else if (t.status === 'void') result = 'void';
    else if (t.coffee_at) result = 'already_taken';
    else if (!ev.coffeeEligible(t, noTags)) result = 'not_eligible';
    else result = 'sold_out';
  }

  const counts = await ev.coffeeCounts(env.DB, t.event_slug);
  const taken = Number(counts?.taken ?? 0);
  return json({
    result, holder_name: t.holder_name, ticket_type: t.type_name, seq: t.seq, quantity: t.quantity,
    event_title: t.title, coffee_at: t.coffee_at, checked_in_at: t.checked_in_at, tag: t.tag,
    taken, stock, left: stock ? Math.max(0, stock - taken) : null,
  });
}

/**
 * Door scanner. One call per scan; the database guarantees a ticket can be checked in only once
 * even if two phones scan it at the same instant.
 */
export async function handleAdminScan({ request, env, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  let body;
  try { body = await readJson(request); } catch { return bad('Invalid request'); }

  const code = cleanTicketCode(body.code);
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
    result, holder_name: t.holder_name, ticket_type: t.type_name, seq: t.seq, quantity: t.quantity, member: !!t.member_free && t.seq === 1,
    event_title: t.title, checked_in_at: t.checked_in_at,
  });
}
