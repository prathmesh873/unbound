// SQL for events, orders and tickets. Works on D1 (prepare/bind/first/all/run/batch only).

// An unpaid checkout holds its seats this long, so two people can't both grab the last ticket.
export const HOLD_SECONDS = 15 * 60;

export const getEvent = (DB, slug) => DB.prepare('SELECT * FROM events WHERE slug = ?1').bind(slug).first();

export async function listPublishedEvents(DB, now) {
  // Keep a run listed for 6 hours after it starts, so late arrivals still see the page.
  const { results } = await DB.prepare(
    `SELECT * FROM events WHERE status = 'published' AND starts_at > ?1 ORDER BY starts_at ASC`,
  ).bind(now - 6 * 3600).all();
  return results;
}

export async function listAllEvents(DB) {
  const { results } = await DB.prepare('SELECT * FROM events ORDER BY starts_at DESC').all();
  return results;
}

export function insertEvent(DB, e, now) {
  return DB.prepare(
    `INSERT INTO events (slug, title, description, image_url, location_name, location_address, map_url,
                         starts_at, price, ticket_types, capacity, max_per_order, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)`,
  ).bind(e.slug, e.title, e.description, e.image_url, e.location_name, e.location_address, e.map_url,
    e.starts_at, e.price, e.ticket_types, e.capacity, e.max_per_order, e.status, now).run();
}

export function updateEvent(DB, e, now) {
  return DB.prepare(
    `UPDATE events SET title = ?2, description = ?3, image_url = ?4, location_name = ?5, location_address = ?6,
       map_url = ?7, starts_at = ?8, price = ?9, ticket_types = ?10, capacity = ?11, max_per_order = ?12,
       status = ?13, updated_at = ?14
     WHERE slug = ?1`,
  ).bind(e.slug, e.title, e.description, e.image_url, e.location_name, e.location_address, e.map_url,
    e.starts_at, e.price, e.ticket_types, e.capacity, e.max_per_order, e.status, now).run();
}

/** Seats taken: paid orders plus recent unpaid checkouts still holding seats. */
export async function seatsTaken(DB, slug, now) {
  const row = await DB.prepare(
    `SELECT
       COALESCE((SELECT SUM(quantity) FROM orders
                 WHERE event_slug = ?1 AND (status = 'paid' OR (status = 'created' AND created_at > ?2))), 0) AS booked,
       (SELECT COUNT(*) FROM tickets WHERE event_slug = ?1 AND status = 'void') AS cancelled`,
  ).bind(slug, now - HOLD_SECONDS).first();
  return Math.max(0, Number(row.booked) - Number(row.cancelled));   // a cancelled ticket frees its seat
}

export async function eventStats(DB, slug) {
  const row = await DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM tickets WHERE event_slug = ?1 AND status != 'void') AS tickets,
       (SELECT COUNT(*) FROM tickets WHERE event_slug = ?1 AND status = 'used') AS checked_in,
       (SELECT COALESCE(SUM(amount), 0) FROM orders WHERE event_slug = ?1 AND status = 'paid') AS revenue`,
  ).bind(slug).first();
  return { tickets: Number(row.tickets), checked_in: Number(row.checked_in), revenue: Number(row.revenue) };
}

/** Has this phone already used its one free member ticket for this run? */
export async function memberFreeTaken(DB, slug, phone, now) {
  const row = await DB.prepare(
    `SELECT 1 AS ok FROM orders
     WHERE event_slug = ?1 AND buyer_phone = ?2 AND member_free = 1
       AND (status = 'paid' OR (status = 'created' AND created_at > ?3)) LIMIT 1`,
  ).bind(slug, phone, now - HOLD_SECONDS).first();
  return !!row;
}

/* Tags label an order for sorting attendees: 'general' (the default), 'influencer' (set by hand in
   admin), or a campaign tag carried by a share link, e.g. /run?e=slug&ref=college-fest. */
const TAG = /^[a-z0-9][a-z0-9-]{0,23}$/;

/** The tag as it may be stored. Anything unrecognised falls back to 'general'. */
export function normalizeTag(tag) {
  const t = String(tag ?? '').trim().toLowerCase();
  return TAG.test(t) ? t : 'general';
}

/**
 * A campaign tag from a public share link, or null. Sanitised to a short slug, so a link can never
 * write arbitrary text into the attendee list, nor claim 'influencer' (that stays an admin label).
 */
export function campaignTag(raw) {
  const t = String(raw ?? '').trim().toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .slice(0, 24)
    .replace(/^-+|-+$/g, '');
  if (!t || t === 'general' || t === 'influencer') return null;
  return TAG.test(t) ? t : null;
}

export function insertOrder(DB, o, now) {
  return DB.prepare(
    `INSERT INTO orders (id, event_slug, buyer_name, buyer_email, buyer_phone, quantity, amount, member_free,
                         items, source, note, email_status, claim_token, coupon_code, coupon_discount, tag, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, 'created', ?9, ?9)`,
  ).bind(o.id, o.event_slug, o.buyer_name, o.buyer_email, o.buyer_phone, o.quantity, o.amount, o.member_free ? 1 : 0, now,
    o.items || '[]', o.source || 'online', o.note ?? null, o.email_status || 'pending', o.claim_token ?? null,
    o.coupon_code ?? null, o.coupon_discount || 0, normalizeTag(o.tag)).run();
}

/* ───────────── discount coupons ───────────── */

export async function listCoupons(DB, slug) {
  const { results } = await DB.prepare(
    'SELECT code, kind, value, max_uses, used_count, label, active FROM coupons WHERE event_slug = ?1 ORDER BY code',
  ).bind(slug).all();
  return results;
}

export const getCoupon = (DB, slug, code) =>
  DB.prepare('SELECT code, kind, value, max_uses, used_count, label, active FROM coupons WHERE event_slug = ?1 AND code = ?2')
    .bind(slug, code).first();

/** Replace a run's coupons with `coupons`, keeping the used_count of any code that survives the edit. */
export async function syncCoupons(DB, slug, coupons, now) {
  const kept = new Map((await listCoupons(DB, slug)).map((c) => [c.code, c.used_count]));
  const stmts = [DB.prepare('DELETE FROM coupons WHERE event_slug = ?1').bind(slug)];
  for (const c of coupons) {
    stmts.push(DB.prepare(
      `INSERT INTO coupons (event_slug, code, kind, value, max_uses, used_count, label, active, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
    ).bind(slug, c.code, c.kind, c.value, c.max_uses, kept.get(c.code) || 0, c.label ?? null, c.active, now));
  }
  await DB.batch(stmts);
}

/** Count one redemption. Called exactly once per order, only when it is confirmed paid. */
export function redeemCoupon(DB, slug, code, now) {
  return DB.prepare('UPDATE coupons SET used_count = used_count + 1, updated_at = ?3 WHERE event_slug = ?1 AND code = ?2')
    .bind(slug, code, now).run();
}

/** Unpaid payments this phone number has open right now for a run (they each hold seats for 15 minutes). */
export async function openOrdersForPhone(DB, slug, phone, now) {
  const row = await DB.prepare(
    `SELECT COUNT(*) AS n FROM orders
     WHERE event_slug = ?1 AND buyer_phone = ?2 AND status = 'created' AND amount > 0 AND created_at > ?3`,
  ).bind(slug, phone, now - HOLD_SECONDS).first();
  return Number(row.n);
}

export const getOrder = (DB, id) => DB.prepare('SELECT * FROM orders WHERE id = ?1').bind(id).first();

/* ───────────── Playo import (tickets for buyers who paid on Playo) ───────────── */

/** Phones already imported from Playo for this run, so a re-import doesn't double-issue. */
export async function playoPhones(DB, slug) {
  const { results } = await DB.prepare(`SELECT DISTINCT buyer_phone FROM orders WHERE event_slug = ?1 AND source = 'playo'`).bind(slug).all();
  return results.map((r) => r.buyer_phone);
}

/** Paid Playo orders for this run whose ticket email hasn't been sent yet. */
export async function playoOrdersToEmail(DB, slug) {
  const { results } = await DB.prepare(
    `SELECT id FROM orders WHERE event_slug = ?1 AND source = 'playo' AND status = 'paid' AND email_status != 'sent' ORDER BY created_at ASC`,
  ).bind(slug).all();
  return results.map((r) => r.id);
}

/**
 * Mark an order paid and create its tickets in ONE atomic batch.
 * Safe to call any number of times, from the browser and the webhook at once:
 *  - the UPDATE only matches an order that is still 'created'
 *  - tickets are INSERT OR IGNORE on (order, seq), so repeats never add extras
 *  - a crashed earlier attempt is healed by the next call filling in missing tickets
 */
export async function markPaidAndIssueTickets(DB, order, paymentId, codes, typeNames, now) {
  const stmts = [
    DB.prepare(
      `UPDATE orders SET status = 'paid', payment_id = ?2, paid_at = ?3, updated_at = ?3
       WHERE id = ?1 AND status = 'created'`,
    ).bind(order.id, paymentId ?? null, now),
  ];
  codes.forEach((code, i) => {
    stmts.push(DB.prepare(
      `INSERT OR IGNORE INTO tickets (code, order_id, seq, event_slug, holder_name, type_name, status, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?7, 'valid', ?6
       WHERE EXISTS (SELECT 1 FROM orders WHERE id = ?2 AND status = 'paid')`,
    ).bind(code, order.id, i + 1, order.event_slug, order.buyer_name, now, (typeNames && typeNames[i]) || null));
  });
  const results = await DB.batch(stmts);
  return results[0].meta.changes === 1; // true = this call is the one that marked it paid
}

export async function ticketsForOrder(DB, orderId) {
  const { results } = await DB.prepare(
    'SELECT code, seq, holder_name, type_name, status, checked_in_at FROM tickets WHERE order_id = ?1 ORDER BY seq',
  ).bind(orderId).all();
  return results;
}

/** Take the one-time right to send the email (exactly one caller wins). */
export async function claimEmailSend(DB, orderId, now) {
  const r = await DB.prepare(
    `UPDATE orders SET email_status = 'sending', updated_at = ?2 WHERE id = ?1 AND email_status IN ('pending', 'failed', 'skipped')`,
  ).bind(orderId, now).run();
  return r.meta.changes === 1;
}

export function setEmailResult(DB, orderId, status, error, now) {
  return DB.prepare(
    'UPDATE orders SET email_status = ?2, email_error = ?3, updated_at = ?4 WHERE id = ?1',
  ).bind(orderId, status, error ?? null, now).run();
}

export function getTicketDetail(DB, code) {
  return DB.prepare(
    `SELECT t.code, t.seq, t.status, t.checked_in_at, t.coffee_at, t.coffee_ok, t.holder_name, t.type_name, t.event_slug,
            o.tag, o.quantity, o.member_free, o.buyer_phone, o.buyer_name, o.buyer_email, o.id AS order_id,
            e.title, e.starts_at, e.image_url, e.location_name, e.location_address, e.map_url
     FROM tickets t JOIN orders o ON o.id = t.order_id JOIN events e ON e.slug = t.event_slug
     WHERE t.code = ?1`,
  ).bind(code).first();
}

/** Check a ticket in. Only one caller can ever flip it from valid to used. */
export async function useTicket(DB, code, eventSlug, now) {
  const r = await DB.prepare(
    `UPDATE tickets SET status = 'used', checked_in_at = ?2
     WHERE code = ?1 AND status = 'valid' AND (?3 IS NULL OR event_slug = ?3)`,
  ).bind(code, now, eventSlug ?? null).run();
  return r.meta.changes === 1;
}

/* ── Free coffee ──────────────────────────────────────────────────────────────
   One coffee per ticket, redeemed by scanning the same QR the buyer already has.
   The entry scan (useTicket) and the coffee scan are independent: checking in does
   not spend the coffee, and taking the coffee does not check anyone in. */

/** How many coffees a run may hand out in all. 0 = unlimited. */
export async function coffeeStock(DB) {
  const row = await DB.prepare("SELECT value FROM settings WHERE key = 'coffee_stock'").first();
  const n = Number(row?.value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : COFFEE_STOCK_DEFAULT;
}

export const COFFEE_STOCK_DEFAULT = 80;

/** Tags that get no free coffee. Every other tag does. Stored as a comma-separated list. */
export const COFFEE_NO_TAGS_DEFAULT = ['volunteer'];

export async function coffeeNoTags(DB) {
  const row = await DB.prepare("SELECT value FROM settings WHERE key = 'coffee_no_tags'").first();
  if (row === null || row === undefined) return COFFEE_NO_TAGS_DEFAULT.slice();
  return String(row.value).split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
}

/**
 * Is this ticket entitled to a coffee? coffee_ok decides when it is set (1 yes, 0 no);
 * with it unset the order's tag decides, so re-tagging someone in the app takes effect
 * on their next scan with nothing to reissue.
 */
export function coffeeEligible(ticket, noTags) {
  if (ticket.coffee_ok === 1) return true;
  if (ticket.coffee_ok === 0) return false;
  return !noTags.includes(String(ticket.tag ?? '').toLowerCase());
}

/** Give one ticket its own answer, whatever its tag says. null hands it back to the tag. */
export function setTicketCoffeeOk(DB, code, value) {
  return DB.prepare('UPDATE tickets SET coffee_ok = ?2 WHERE code = ?1')
    .bind(code, value === null ? null : (value ? 1 : 0)).run();
}

export function coffeeCounts(DB, slug) {
  return DB.prepare(
    `SELECT COUNT(*) AS tickets,
            COUNT(coffee_at) AS taken
     FROM tickets WHERE event_slug = ?1 AND status != 'void'`,
  ).bind(slug).first();
}

/**
 * Hand over one coffee. Only one caller can ever flip a ticket from "not taken" to taken,
 * so two phones scanning the same QR at the same instant cannot both succeed: the
 * `coffee_at IS NULL` test and the write happen in a single statement. The stock limit is
 * checked in the same statement, so the run cannot go over it either.
 */
export async function redeemCoffee(DB, code, eventSlug, now, stock, noTags = []) {
  // The tag list goes in as its own placeholders so a tag can never be read as SQL.
  const holes = noTags.map((_, i) => `?${5 + i}`).join(', ');
  const byTag = noTags.length
    ? `(SELECT tag FROM orders WHERE orders.id = tickets.order_id) NOT IN (${holes})`
    : '1 = 1';
  const r = await DB.prepare(
    `UPDATE tickets SET coffee_at = ?2
     WHERE code = ?1
       AND coffee_at IS NULL
       AND status != 'void'
       AND (?3 IS NULL OR event_slug = ?3)
       AND (coffee_ok = 1 OR (coffee_ok IS NULL AND ${byTag}))
       AND (?4 = 0 OR (SELECT COUNT(coffee_at) FROM tickets AS seen
                       WHERE seen.event_slug = tickets.event_slug AND seen.status != 'void') < ?4)`,
  ).bind(code, now, eventSlug ?? null, stock ?? 0, ...noTags).run();
  return r.meta.changes === 1;
}

export async function attendees(DB, slug) {
  const { results } = await DB.prepare(
    `SELECT t.code, t.seq, t.holder_name, t.type_name, t.status, t.checked_in_at, t.void_reason, t.coffee_at, t.coffee_ok,
            o.id AS order_id, o.buyer_name, o.buyer_email, o.buyer_phone, o.member_free, o.amount,
            o.quantity, o.email_status, o.paid_at, o.source, o.note, o.coupon_code, o.coupon_discount, o.tag
     FROM tickets t JOIN orders o ON o.id = t.order_id
     WHERE t.event_slug = ?1 ORDER BY o.paid_at ASC, t.seq ASC`,
  ).bind(slug).all();
  return results;
}

/** The ticket types a run sells. A run with none configured sells one "General" ticket at its base price. */
export function effectiveTypes(event) {
  let types = [];
  try { types = JSON.parse(event.ticket_types || '[]'); } catch { types = []; }
  if (Array.isArray(types) && types.length) return types;
  return [{ id: 'general', name: 'General', price: event.price }];
}

/* ───────────── admin actions on tickets and orders ───────────── */

const changed = (r) => r.meta.changes === 1;

export async function voidTicket(DB, code, reason, now) {
  return changed(await DB.prepare(
    `UPDATE tickets SET status = 'void', void_reason = ?2 WHERE code = ?1 AND status = 'valid'`,
  ).bind(code, reason ?? null).run());
}
export async function restoreTicket(DB, code) {
  return changed(await DB.prepare(
    `UPDATE tickets SET status = 'valid', void_reason = NULL WHERE code = ?1 AND status = 'void'`,
  ).bind(code).run());
}
export async function undoCheckIn(DB, code) {
  return changed(await DB.prepare(
    `UPDATE tickets SET status = 'valid', checked_in_at = NULL WHERE code = ?1 AND status = 'used'`,
  ).bind(code).run());
}
export function renameTicket(DB, code, name) {
  return DB.prepare('UPDATE tickets SET holder_name = ?2 WHERE code = ?1').bind(code, name).run();
}
/** Permanently remove a ticket. If it was the last ticket on its order, remove the order too. */
export async function deleteTicket(DB, code) {
  const row = await DB.prepare('SELECT order_id FROM tickets WHERE code = ?1').bind(code).first();
  if (!row) return { deleted: false };
  await DB.prepare('DELETE FROM tickets WHERE code = ?1').bind(code).run();
  const left = await DB.prepare('SELECT COUNT(*) AS n FROM tickets WHERE order_id = ?1').bind(row.order_id).first();
  const n = left ? Number(left.n) : 0;
  let orderDeleted = false;
  if (n === 0) {
    await DB.prepare('DELETE FROM orders WHERE id = ?1').bind(row.order_id).run();
    orderDeleted = true;
  } else {
    await DB.prepare('UPDATE orders SET quantity = ?2 WHERE id = ?1').bind(row.order_id, n).run();   // keep the seat count honest
  }
  return { deleted: true, order_id: row.order_id, orderDeleted };
}
/** Remove an unconfirmed "payment to check" order. Refuses paid orders and any order with a live ticket. */
export async function deleteCreatedOrder(DB, id) {
  const order = await DB.prepare('SELECT id, status FROM orders WHERE id = ?1').bind(id).first();
  if (!order) return { deleted: false, reason: 'not_found' };
  if (order.status === 'paid') return { deleted: false, reason: 'paid' };
  const live = await DB.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE order_id = ?1 AND status != 'void'`).bind(id).first();
  if (live && Number(live.n) > 0) return { deleted: false, reason: 'has_tickets' };
  await DB.prepare('DELETE FROM tickets WHERE order_id = ?1').bind(id).run();   // clear any void stubs
  await DB.prepare('DELETE FROM orders WHERE id = ?1').bind(id).run();
  return { deleted: true };
}
export function updateOrderBuyer(DB, id, { name, email, phone }, now) {
  return DB.prepare('UPDATE orders SET buyer_name = ?2, buyer_email = ?3, buyer_phone = ?4, updated_at = ?5 WHERE id = ?1').bind(id, name, email, phone, now).run();
}
export function setOrderTag(DB, id, tag, now) {
  return DB.prepare('UPDATE orders SET tag = ?2, updated_at = ?3 WHERE id = ?1').bind(id, tag === 'influencer' ? 'influencer' : 'general', now).run();
}

/** Orders that were started but never confirmed paid: possible "paid but no ticket" cases. */
export async function stuckOrders(DB, now, minAgeSeconds = 10 * 60) {
  const { results } = await DB.prepare(
    `SELECT o.id, o.event_slug, e.title, o.buyer_name, o.buyer_email, o.buyer_phone, o.quantity, o.amount, o.created_at
     FROM orders o JOIN events e ON e.slug = o.event_slug
     WHERE o.status = 'created' AND o.amount > 0 AND o.created_at < ?1 AND o.created_at > ?2
     ORDER BY o.created_at DESC LIMIT 100`,
  ).bind(now - minAgeSeconds, now - 7 * 86400).all();
  return results;
}

/** Every paid order of a run with at least one live ticket, one row per buyer email. */
export async function buyersForMessage(DB, slug, orderIds) {
  const { results } = await DB.prepare(
    `SELECT o.id, o.buyer_name, o.buyer_email
     FROM orders o
     WHERE o.event_slug = ?1 AND o.status = 'paid'
       AND EXISTS (SELECT 1 FROM tickets t WHERE t.order_id = o.id AND t.status != 'void')
     ORDER BY o.paid_at ASC`,
  ).bind(slug).all();
  const wanted = orderIds ? new Set(orderIds) : null;
  const seen = new Set();
  return results.filter((r) => {
    if (wanted && !wanted.has(r.id)) return false;
    const key = String(r.buyer_email).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function logAdmin(DB, action, target, detail, now) {
  return DB.prepare('INSERT INTO admin_log (at, action, target, detail) VALUES (?1, ?2, ?3, ?4)')
    .bind(now, action, target ?? null, detail ? String(detail).slice(0, 500) : null).run();
}
export async function listLog(DB, limit = 100) {
  const { results } = await DB.prepare('SELECT at, action, target, detail FROM admin_log ORDER BY id DESC LIMIT ?1').bind(limit).all();
  return results;
}
