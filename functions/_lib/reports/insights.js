import * as ev from '../events/db.js';

// All-time and recent numbers for the admin Insights view: money in, tickets sold, who showed up,
// members, and how each run and coupon is doing. Read-only aggregation over the live tables.

const IST_OFFSET = 19800; // +05:30
const istDay = (ts) => Math.floor((ts + IST_OFFSET) / 86400);           // day index in India time
const dayLabel = (dayIdx) =>
  new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' })
    .format(new Date((dayIdx * 86400 - IST_OFFSET + 43200) * 1000));     // noon IST, so the date never slips

export async function buildInsights(DB, now, days = 14) {
  const one = (sql, ...p) => DB.prepare(sql).bind(...p).first();
  const all = async (sql, ...p) => (await DB.prepare(sql).bind(...p).all()).results;

  const t = await one(
    `SELECT
       (SELECT COALESCE(SUM(amount), 0) FROM orders WHERE status = 'paid') AS ticket_revenue,
       (SELECT COUNT(*) FROM orders WHERE status = 'paid') AS bookings,
       (SELECT COALESCE(SUM(coupon_discount), 0) FROM orders WHERE status = 'paid') AS coupon_discount,
       (SELECT COUNT(*) FROM tickets WHERE status != 'void') AS tickets_sold,
       (SELECT COUNT(*) FROM tickets WHERE status = 'used') AS checked_in,
       (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE status = 'captured') AS membership_revenue,
       (SELECT COUNT(*) FROM members) AS total_members,
       (SELECT COUNT(DISTINCT member_id) FROM subscriptions WHERE access_until > ?1) AS active_members`,
    now,
  );

  // Tickets and ticket money per India-time day across the window (buckets kept even when empty, so the chart is continuous).
  const startDay = istDay(now) - (days - 1);
  const from = startDay * 86400 - IST_OFFSET;
  const byDay = new Map();
  for (let i = 0; i < days; i++) { const d = startDay + i; byDay.set(d, { label: dayLabel(d), tickets: 0, revenue: 0 }); }
  for (const o of await all(`SELECT paid_at, quantity, amount FROM orders WHERE status = 'paid' AND paid_at >= ?1`, from)) {
    const row = byDay.get(istDay(o.paid_at));
    if (row) { row.tickets += Number(o.quantity); row.revenue += Number(o.amount); }
  }
  const sales_by_day = [...byDay.values()];

  // One row per run (newest first), with its sold / checked-in / revenue.
  const runs = [];
  for (const e of await all(`SELECT slug, title, starts_at, status, capacity FROM events ORDER BY starts_at DESC LIMIT 50`)) {
    const s = await ev.eventStats(DB, e.slug);
    runs.push({ slug: e.slug, title: e.title, starts_at: e.starts_at, status: e.status, capacity: e.capacity, sold: s.tickets, checked_in: s.checked_in, revenue: s.revenue });
  }

  // Coupon performance: how many times each was redeemed and the rupees it gave away (flat value shown in rupees).
  const coupons = (await all(
    `SELECT c.event_slug, c.code, c.kind, c.value, c.used_count,
            COALESCE((SELECT SUM(o.coupon_discount) FROM orders o
                      WHERE o.event_slug = c.event_slug AND o.coupon_code = c.code AND o.status = 'paid'), 0) AS discount_given
     FROM coupons c ORDER BY c.used_count DESC, c.event_slug, c.code`,
  )).map((c) => ({ ...c, value: c.kind === 'flat' ? c.value / 100 : c.value }));

  const tickets_sold = Number(t.tickets_sold);
  const checked_in = Number(t.checked_in);
  return {
    totals: {
      ticket_revenue: Number(t.ticket_revenue),
      membership_revenue: Number(t.membership_revenue),
      total_revenue: Number(t.ticket_revenue) + Number(t.membership_revenue),
      bookings: Number(t.bookings),
      tickets_sold,
      checked_in,
      attendance_rate: tickets_sold ? Math.round((checked_in / tickets_sold) * 100) : 0,
      coupon_discount: Number(t.coupon_discount),
      total_members: Number(t.total_members),
      active_members: Number(t.active_members),
    },
    sales_by_day,
    runs,
    coupons,
  };
}
