// All SQL lives here. Uses only prepare/bind/first/all/run/batch so it works on D1.

/**
 * Create the member, or refresh name/email for an existing phone number.
 * An ACTIVE member's details are never overwritten, so nobody can alter a
 * paying member's record just by typing their phone number.
 */
export async function upsertMember(DB, { name, email, phone, now }) {
  await DB.prepare(
    `INSERT INTO members (phone, name, email, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?4)
     ON CONFLICT(phone) DO UPDATE SET
       name = excluded.name, email = excluded.email, updated_at = excluded.updated_at
     WHERE NOT EXISTS (
       SELECT 1 FROM subscriptions s
       WHERE s.member_id = members.id AND s.access_until > ?4
     )`,
  ).bind(phone, name, email, now).run();
  return DB.prepare('SELECT id, phone, name, email FROM members WHERE phone = ?1').bind(phone).first();
}

export async function hasActiveAccess(DB, memberId, now) {
  const row = await DB.prepare(
    'SELECT 1 AS ok FROM subscriptions WHERE member_id = ?1 AND access_until > ?2 LIMIT 1',
  ).bind(memberId, now).first();
  return !!row;
}

/** An unpaid subscription created recently, so a retry reuses it instead of piling up new ones. */
export function findReusableSubscription(DB, memberId, createdAfter) {
  return DB.prepare(
    `SELECT id FROM subscriptions
     WHERE member_id = ?1 AND status = 'created' AND created_at > ?2
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).bind(memberId, createdAfter).first();
}

export function insertSubscription(DB, { id, memberId, now }) {
  return DB.prepare(
    `INSERT INTO subscriptions (id, member_id, status, created_at, updated_at)
     VALUES (?1, ?2, 'created', ?3, ?3)`,
  ).bind(id, memberId, now).run();
}

export function getSubscription(DB, id) {
  return DB.prepare('SELECT * FROM subscriptions WHERE id = ?1').bind(id).first();
}

/** After the browser reports a successful checkout (signature already verified). */
export async function applyCheckoutResult(DB, { id, paid, accessUntil, paidCount, now }) {
  if (paid) {
    await DB.prepare(
      `UPDATE subscriptions SET status = 'active',
         access_until = MAX(access_until, ?2), paid_count = MAX(paid_count, ?3), updated_at = ?4
       WHERE id = ?1 AND status IN ('created', 'authenticated')`,
    ).bind(id, accessUntil, paidCount, now).run();
  } else {
    await DB.prepare(
      `UPDATE subscriptions SET status = 'authenticated', updated_at = ?2
       WHERE id = ?1 AND status = 'created'`,
    ).bind(id, now).run();
  }
}

/**
 * Apply one webhook event. Rules that make this safe against retries and
 * out-of-order delivery:
 *  - status only changes if this event is at least as new as the last one applied
 *  - access_until and paid_count can only move forward
 *  - the payment row is keyed by payment id, so a repeat is ignored
 */
export async function applyWebhookPlan(DB, plan, memberId, now) {
  const stmts = [];
  if (plan.payment) {
    stmts.push(insertPaymentStmt(DB, {
      ...plan.payment,
      subscriptionId: plan.subscriptionId,
      memberId,
      status: 'captured',
      error: null,
      createdAt: plan.createdAt || now,
    }));
  }
  stmts.push(
    DB.prepare(
      `UPDATE subscriptions SET
         status        = CASE WHEN ?1 >= last_event_at THEN ?2 ELSE status END,
         last_event_at = MAX(last_event_at, ?1),
         access_until  = MAX(access_until, ?3),
         paid_count    = MAX(paid_count, ?4),
         updated_at    = ?5
       WHERE id = ?6`,
    ).bind(plan.createdAt, plan.status, plan.accessUntil, plan.paidCount, now, plan.subscriptionId),
  );
  await DB.batch(stmts);
}

export async function recordFailedPayment(DB, plan, memberId, now) {
  await insertPaymentStmt(DB, {
    ...plan.payment,
    subscriptionId: plan.subscriptionId,
    memberId,
    status: 'failed',
    createdAt: plan.createdAt || now,
  }).run();
}

function insertPaymentStmt(DB, p) {
  return DB.prepare(
    `INSERT OR IGNORE INTO payments
       (payment_id, subscription_id, member_id, amount, currency, status, method, error, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  ).bind(
    p.id, p.subscriptionId, p.memberId, p.amount ?? null, p.currency || 'INR',
    p.status, p.method ?? null, p.error ?? null, p.createdAt,
  );
}

export async function eventSeen(DB, eventId) {
  return !!(await DB.prepare('SELECT 1 AS ok FROM webhook_events WHERE event_id = ?1').bind(eventId).first());
}

export function recordEvent(DB, eventId, event, now) {
  return DB.prepare(
    'INSERT OR IGNORE INTO webhook_events (event_id, event, received_at) VALUES (?1, ?2, ?3)',
  ).bind(eventId, event, now).run();
}

const MEMBER_SUMMARY_SQL = `
  SELECT m.id, m.name, m.phone, m.email, m.created_at,
         COALESCE((SELECT MAX(s.access_until) FROM subscriptions s WHERE s.member_id = m.id), 0) AS access_until,
         (SELECT s.status FROM subscriptions s WHERE s.member_id = m.id
            ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1) AS subscription_status,
         COALESCE((SELECT MAX(s.paid_count) FROM subscriptions s WHERE s.member_id = m.id), 0) AS paid_count,
         (SELECT MIN(p.created_at) FROM payments p WHERE p.member_id = m.id AND p.status = 'captured') AS first_paid
  FROM members m`;

export async function listMembers(DB) {
  const { results } = await DB.prepare(`${MEMBER_SUMMARY_SQL} ORDER BY m.created_at DESC, m.id DESC`).all();
  return results;
}

export function findMemberByPhone(DB, phone) {
  return DB.prepare(`${MEMBER_SUMMARY_SQL} WHERE m.phone = ?1`).bind(phone).first();
}

export async function recentPayments(DB, memberId, limit = 5) {
  const { results } = await DB.prepare(
    `SELECT payment_id, subscription_id, amount, currency, status, method, error, created_at
     FROM payments WHERE member_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2`,
  ).bind(memberId, limit).all();
  return results;
}

export function memberForSubscription(DB, subscriptionId) {
  return DB.prepare(
    `SELECT m.name, m.phone, m.email FROM subscriptions s JOIN members m ON m.id = s.member_id WHERE s.id = ?1`,
  ).bind(subscriptionId).first();
}
