import { json, readJson, validateMember, normalizePhone, timingSafeEqual, nowSeconds, cleanEnv, csvCell } from './util.js';
import * as rzp from './razorpay.js';
import * as db from './db.js';
import { planWebhookEvent, hasAccess, inactiveReason } from './membership.js';
import { fulfillOrder } from './tickets.js';
import { notifyOwner, instantAlertsOn, membershipAlert, ownerAddress } from './owner.js';

// An unpaid subscription younger than this is reused if the same person retries.
const REUSE_WINDOW_SECONDS = 30 * 60;

const payConfigured = (env) =>
  !!(env.DB && env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET && env.RAZORPAY_PLAN_ID);

/* ───────────────────────── POST /api/subscribe ───────────────────────── */

export async function handleSubscribe({ request, env, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!payConfigured(env)) return json({ error: 'Memberships are not available right now.' }, 503);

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
      created = await rzp.createSubscription(env, fetchFn, { member_id: String(member.id), phone });
    } catch (err) {
      console.error('razorpay create subscription failed:', err.message);
      // Not 502/504: Cloudflare swaps those for its own generic error page and hides this body.
      // `detail` is Razorpay's own error text (e.g. "Authentication failed"); it contains no secrets.
      return json({ error: 'Could not start the payment. Please try again.', detail: String(err.message).slice(0, 200) }, 500);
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

/* ────────────────────────── POST /api/verify ─────────────────────────── */
// Called by the browser after Razorpay Checkout succeeds. It never grants
// anything on the browser's word alone: the signature must verify, and paid
// access is only recorded if Razorpay itself confirms the charge.

export async function handleVerify({ request, env, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!payConfigured(env)) return json({ error: 'Memberships are not available right now.' }, 503);

  let body;
  try { body = await readJson(request); } catch { return json({ error: 'Invalid request' }, 400); }

  const paymentId = body.razorpay_payment_id;
  const subscriptionId = body.razorpay_subscription_id;
  const signature = body.razorpay_signature;

  const valid = await rzp.verifyPaymentSignature(env.RAZORPAY_KEY_SECRET, { paymentId, subscriptionId, signature });
  if (!valid) return json({ error: 'Payment verification failed' }, 400);

  const sub = await db.getSubscription(env.DB, subscriptionId);
  if (!sub) return json({ error: 'Unknown subscription' }, 404);

  // Best effort: ask Razorpay what really happened. If this fails, the webhook will catch up.
  let remote = null;
  try { remote = await rzp.fetchSubscription(env, fetchFn, subscriptionId); } catch (err) {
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

/* ─────────────────────────── GET /api/status ─────────────────────────── */
// Lets the success screen poll while the webhook catches up. Returns only
// a status and a yes/no, never any personal details.

export async function handleStatus({ request, env, now = nowSeconds() }) {
  const id = new URL(request.url).searchParams.get('subscription_id') || '';
  if (!/^sub_[A-Za-z0-9]{6,40}$/.test(id)) return json({ error: 'Invalid subscription id' }, 400);
  const sub = await db.getSubscription(env.DB, id);
  if (!sub) return json({ error: 'Not found' }, 404);
  return json({ status: sub.status, active: hasAccess(sub.access_until, now) });
}

/* ─────────────────────────── POST /api/webhook ───────────────────────── */

export async function handleWebhook({ request, env, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!env.RAZORPAY_WEBHOOK_SECRET || !env.DB) return json({ error: 'Webhook not configured' }, 503);

  const raw = await request.text(); // must be the exact bytes Razorpay signed
  const valid = await rzp.verifyWebhookSignature(
    env.RAZORPAY_WEBHOOK_SECRET, raw, request.headers.get('x-razorpay-signature'),
  );
  if (!valid) return json({ error: 'Invalid signature' }, 401);

  let evt;
  try { evt = JSON.parse(raw); } catch { return json({ error: 'Invalid JSON' }, 400); }

  const eventId = request.headers.get('x-razorpay-event-id');

  try {
    if (eventId && (await db.eventSeen(env.DB, eventId))) return json({ ok: true, duplicate: true });

    // One-time ticket payments: issue the tickets even if the buyer closed their browser after paying.
    if (evt?.event === 'order.paid') {
      const orderId = evt.payload?.order?.entity?.id;
      const paymentId = evt.payload?.payment?.entity?.id;
      let result = 'ignored';
      if (orderId && paymentId) {
        const done = await fulfillOrder({ env, orderId, paymentId, now, fetchFn });
        result = done.found ? 'order_fulfilled' : 'unknown_order';
      }
      if (eventId) await db.recordEvent(env.DB, eventId, 'order.paid', now);
      return json({ ok: true, result });
    }

    const plan = planWebhookEvent(evt);
    let result = 'ignored';

    if (plan?.kind === 'subscription') {
      const sub = await db.getSubscription(env.DB, plan.subscriptionId);
      if (sub) {
        await db.applyWebhookPlan(env.DB, plan, sub.member_id, now);
        result = 'applied';
        if (instantAlertsOn(env) && ownerAddress(env)) {
          try {
            const alert = membershipAlert(plan, await db.memberForSubscription(env.DB, plan.subscriptionId));
            if (alert) await notifyOwner(env, fetchFn, alert);
          } catch (err) { console.error('owner alert failed:', err.message); }
        }
      } else {
        console.error('webhook for unknown subscription', plan.subscriptionId);
        result = 'unknown_subscription';
      }
    } else if (plan?.kind === 'payment_failed') {
      const sub = plan.subscriptionId ? await db.getSubscription(env.DB, plan.subscriptionId) : null;
      if (sub) {
        await db.recordFailedPayment(env.DB, plan, sub.member_id, now);
        result = 'failed_payment_recorded';
      } else {
        result = 'unknown_subscription';
      }
    }

    if (eventId) await db.recordEvent(env.DB, eventId, String(evt?.event ?? 'unknown'), now);
    return json({ ok: true, result });
  } catch (err) {
    // A 5xx makes Razorpay retry later, which is what we want for a database hiccup.
    console.error('webhook processing failed:', err.message);
    return json({ error: 'Processing failed' }, 500);
  }
}

/* ───────────────────────────── Admin (token) ─────────────────────────── */

export function isAdmin(request, env) {
  // A short or missing token disables admin entirely rather than guarding it weakly.
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 16) return false;
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return timingSafeEqual(token, env.ADMIN_TOKEN);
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
  };
}

export async function handleAdminMembers({ request, env, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!isAdmin(request, env)) return json({ error: 'Unauthorized' }, 401);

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
    const cols = ['name', 'phone', 'email', 'active', 'reason', 'subscription_status', 'access_until', 'joined'];
    const lines = [cols.join(',')].concat(members.map((m) => cols.map((c) => csvCell(m[c])).join(',')));
    return new Response(lines.join('\n'), {
      headers: { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  return json({ counts, members });
}

export async function handleAdminLookup({ request, env, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!isAdmin(request, env)) return json({ error: 'Unauthorized' }, 401);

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
