import { json, readJson, SECURITY_HEADERS } from '../shared/http.js';
import { validateMember, normalizePhone } from '../shared/validate.js';
import { nowSeconds, cleanEnv, csvCell } from '../shared/util.js';
import { requireAdmin, rateLimit, tooMany } from '../shared/security.js';
import * as rzpApi from '../razorpay/api.js';
import * as rzpSig from '../razorpay/signatures.js';
import * as db from './db.js';
import { trackMembership } from './tracking.js';
import { hasAccess, inactiveReason } from './rules.js';

// The monthly membership: join, confirm payment, check status, and the admin member list.

// An unpaid subscription younger than this is reused if the same person retries.
const REUSE_WINDOW_SECONDS = 30 * 60;

const payConfigured = (env) =>
  !!(env.DB && env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET && env.RAZORPAY_PLAN_ID);

export async function handleSubscribe({ request, env, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!payConfigured(env)) return json({ error: 'Memberships are not available right now.' }, 503);
  const limited = await rateLimit(env.DB, 'subscribe', request, 30, 600, now);
  if (!limited.allowed) return tooMany(limited.retryAfter);

  let body;
  try { body = await readJson(request); } catch { return json({ error: 'Invalid request' }, 400); }

  const parsed = validateMember(body);
  if (!parsed.ok) return json({ error: 'Please check your details', fields: parsed.errors }, 400);
  const { name, email, phone } = parsed.value;

  const member = await db.upsertMember(env.DB, { name, email, phone, now });

  if (await db.hasActiveAccess(env.DB, member.id, now)) {
    return json({ error: 'This number already has an active membership.', code: 'ALREADY_ACTIVE' }, 409);
  }

  let subscriptionId = (await db.findReusableSubscription(env.DB, member.id, now - REUSE_WINDOW_SECONDS))?.id;

  if (!subscriptionId) {
    let created;
    try {
      created = await rzpApi.createSubscription(env, fetchFn, { member_id: String(member.id), phone });
    } catch (err) {
      console.error('razorpay create subscription failed:', err.message);
      // Not 502/504: Cloudflare swaps those for its own generic error page and hides this body.
      return json({ error: 'Could not start the payment. Please try again.' }, 500);   // the reason stays in our logs
    }
    await db.insertSubscription(env.DB, { id: created.id, memberId: member.id, now });
    subscriptionId = created.id;
  }

  return json({
    subscription_id: subscriptionId,
    key_id: env.RAZORPAY_KEY_ID,
    prefill: { name, email, contact: `+91${phone}` },
  });
}

export async function handleVerify({ request, env, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!payConfigured(env)) return json({ error: 'Memberships are not available right now.' }, 503);
  const limited = await rateLimit(env.DB, 'verify', request, 120, 600, now);
  if (!limited.allowed) return tooMany(limited.retryAfter);

  let body;
  try { body = await readJson(request); } catch { return json({ error: 'Invalid request' }, 400); }

  const paymentId = body.razorpay_payment_id;
  const subscriptionId = body.razorpay_subscription_id;
  const signature = body.razorpay_signature;

  const valid = await rzpSig.verifyPaymentSignature(env.RAZORPAY_KEY_SECRET, { paymentId, subscriptionId, signature });
  if (!valid) return json({ error: 'Payment verification failed' }, 400);

  const sub = await db.getSubscription(env.DB, subscriptionId);
  if (!sub) return json({ error: 'Unknown subscription' }, 404);

  // Best effort: ask Razorpay what really happened. If this fails, the webhook will catch up.
  let remote = null;
  try { remote = await rzpApi.fetchSubscription(env, fetchFn, subscriptionId); } catch (err) {
    console.error('razorpay fetch subscription failed:', err.message);
  }
  const paid = !!remote && remote.status === 'active' && Number(remote.paid_count) >= 1 && Number(remote.current_end) > 0;

  await db.applyCheckoutResult(env.DB, {
    id: subscriptionId,
    paid,
    accessUntil: paid ? Number(remote.current_end) : 0,
    paidCount: paid ? Number(remote.paid_count) : 0,
    now,
  });

  const fresh = await db.getSubscription(env.DB, subscriptionId);
  return json({ ok: true, status: fresh.status, active: hasAccess(fresh.access_until, now) });
}

export async function handleStatus({ request, env, now = nowSeconds() }) {
  const limited = await rateLimit(env.DB, 'status', request, 300, 600, now);
  if (!limited.allowed) return tooMany(limited.retryAfter);
  const id = new URL(request.url).searchParams.get('subscription_id') || '';
  if (!/^sub_[A-Za-z0-9]{6,40}$/.test(id)) return json({ error: 'Invalid subscription id' }, 400);
  const sub = await db.getSubscription(env.DB, id);
  if (!sub) return json({ error: 'Not found' }, 404);
  const t = trackMembership({ access_until: sub.access_until, subscription_status: sub.status, paid_count: sub.paid_count }, now);
  return json({ status: sub.status, active: hasAccess(sub.access_until, now), days_left: t.days_left, sundays_left: t.sundays_left });
}

function describeMember(row, now) {
  const active = hasAccess(row.access_until, now);
  return {
    name: row.name,
    phone: row.phone,
    email: row.email,
    active,
    reason: active ? null : inactiveReason({ accessUntil: row.access_until, subscriptionStatus: row.subscription_status }),
    subscription_status: row.subscription_status ?? null,
    access_until: row.access_until ? new Date(row.access_until * 1000).toISOString() : null,
    joined: new Date(row.created_at * 1000).toISOString(),
    ...trackMembership(row, now),
  };
}

export async function handleAdminMembers({ request, env, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const filter = url.searchParams.get('status') || 'all';
  if (!['all', 'active', 'inactive'].includes(filter)) return json({ error: 'status must be all, active or inactive' }, 400);

  const all = (await db.listMembers(env.DB)).map((r) => describeMember(r, now));
  const counts = {
    total: all.length,
    active: all.filter((m) => m.active).length,
    inactive: all.filter((m) => !m.active).length,
  };
  const members = all.filter((m) => filter === 'all' || (filter === 'active') === m.active);

  if (url.searchParams.get('format') === 'csv') {
    const cols = ['name', 'phone', 'email', 'active', 'reason', 'subscription_status', 'access_until', 'days_left', 'next_charge', 'sundays_left_count', 'months_paid', 'joined'];
    const lines = [cols.join(',')].concat(members.map((m) => cols.map((c) => csvCell(c === 'sundays_left_count' ? m.sundays_left.length : m[c])).join(',')));
    return new Response(lines.join('\n'), {
      headers: { 'content-type': 'text/csv; charset=utf-8', ...SECURITY_HEADERS },
    });
  }
  return json({ counts, members });
}

export async function handleAdminLookup({ request, env, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  const phone = normalizePhone(new URL(request.url).searchParams.get('phone'));
  if (!phone) return json({ error: 'Enter a valid 10-digit mobile number' }, 400);

  const row = await db.findMemberByPhone(env.DB, phone);
  if (!row) return json({ found: false, active: false });

  return json({
    found: true,
    ...describeMember(row, now),
    payments: await db.recentPayments(env.DB, row.id),
  });
}
