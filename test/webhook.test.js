import test from 'node:test';
import assert from 'node:assert/strict';
import * as handlers from './api/membership.js';
import {
  makeEnv, fakeRazorpay, enroll, webhookRequest, charged, paymentFailed, subscriptionEvent,
  NOW, DAY, MONTH, SECRETS,
} from './helpers.js';
import { hmacHex } from '../functions/_lib/razorpay/signatures.js';

const row = (env, sql, ...p) => ({ ...env.DB.raw.prepare(sql).get(...p) });
const rows = (env, sql, ...p) => env.DB.raw.prepare(sql).all(...p);

async function setup() {
  const env = makeEnv();
  const rz = fakeRazorpay();
  const { subscription_id } = await enroll(env, handlers, rz);
  return { env, rz, sub: subscription_id };
}

async function send(env, event, opts = {}, now = NOW) {
  const res = await handlers.handleWebhook({ request: await webhookRequest(event, opts), env, now });
  return { http: res.status, ...(await res.json()) };
}

async function accessAt(env, sub, now) {
  const res = await handlers.handleStatus({
    request: new Request(`https://x/api/status?subscription_id=${sub}`), env, now,
  });
  const { status, active } = await res.json();
  return { status, active };
}

const subRow = (env) => row(env, 'SELECT status, access_until, paid_count FROM subscriptions');

/* ───────────────────────────── trust: who is calling ───────────────────────────── */

test('webhook: wrong signature is rejected and changes nothing', async () => {
  const { env, sub } = await setup();
  const out = await send(env, charged(sub), { secret: 'attacker' });
  assert.equal(out.http, 401);
  assert.equal(subRow(env).access_until, 0);
  assert.equal(rows(env, 'SELECT * FROM payments').length, 0);
});

test('webhook: missing signature header is rejected', async () => {
  const { env, sub } = await setup();
  const req = new Request('https://x/api/webhook', { method: 'POST', body: JSON.stringify(charged(sub)) });
  const res = await handlers.handleWebhook({ request: req, env, now: NOW });
  assert.equal(res.status, 401);
});

test('webhook: a body edited after signing is rejected', async () => {
  const { env, sub } = await setup();
  const original = JSON.stringify(charged(sub, { currentEnd: NOW + MONTH }));
  const signature = await hmacHex(SECRETS.RAZORPAY_WEBHOOK_SECRET, original);
  const forged = original.replace(String(NOW + MONTH), String(NOW + 100 * MONTH));
  const out = await send(env, null, { rawBody: forged, signature });
  assert.equal(out.http, 401);
  assert.equal(subRow(env).access_until, 0);
});

test('webhook: refuses to run if the webhook secret is not configured', async () => {
  const { env, sub } = await setup();
  env.RAZORPAY_WEBHOOK_SECRET = undefined;
  const out = await send(env, charged(sub));
  assert.equal(out.http, 503);
  assert.equal(subRow(env).access_until, 0);
});

test('webhook: validly signed but malformed JSON is a 400', async () => {
  const { env } = await setup();
  const out = await send(env, null, { rawBody: '{not json' });
  assert.equal(out.http, 400);
});

/* ─────────────────────────────── happy path ────────────────────────────────────── */

test('first successful charge activates the member and records the payment', async () => {
  const { env, sub } = await setup();
  const out = await send(env, charged(sub, { paymentId: 'pay_FIRST', currentEnd: NOW + MONTH }));
  assert.equal(out.http, 200);
  assert.equal(out.result, 'applied');

  assert.deepEqual(subRow(env), { status: 'active', access_until: NOW + MONTH, paid_count: 1 });
  const p = row(env, 'SELECT * FROM payments');
  assert.equal(p.payment_id, 'pay_FIRST');
  assert.equal(p.amount, 59900);
  assert.equal(p.status, 'captured');
  assert.equal(p.method, 'upi');
  assert.deepEqual(await accessAt(env, sub, NOW + 1), { status: 'active', active: true });
});

test('the 4 Sundays: access lasts the whole paid month, then ends', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub, { currentEnd: NOW + MONTH }));
  for (const week of [0, 1, 2, 3]) {
    assert.equal((await accessAt(env, sub, NOW + week * 7 * DAY + DAY)).active, true, `week ${week}`);
  }
  assert.equal((await accessAt(env, sub, NOW + MONTH + 1)).active, false);
});

test('monthly renewal extends access and counts the second payment', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub, { paymentId: 'pay_M1', currentEnd: NOW + MONTH, paidCount: 1 }));
  await send(env, charged(sub, { paymentId: 'pay_M2', currentEnd: NOW + 2 * MONTH, createdAt: NOW + MONTH, paidCount: 2 }));
  assert.deepEqual(subRow(env), { status: 'active', access_until: NOW + 2 * MONTH, paid_count: 2 });
  assert.equal(rows(env, 'SELECT * FROM payments').length, 2);
});

/* ───────────────────────── duplicates and out-of-order delivery ────────────────── */

test('the same delivery sent twice (Razorpay retry) is applied once', async () => {
  const { env, sub } = await setup();
  const evt = charged(sub);
  await send(env, evt, { eventId: 'evt_same' });
  const again = await send(env, evt, { eventId: 'evt_same' });
  assert.equal(again.duplicate, true);
  assert.equal(rows(env, 'SELECT * FROM payments').length, 1);
  assert.equal(rows(env, 'SELECT * FROM webhook_events').length, 1);
});

test('the same charge under a new event id still creates only one payment row', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub, { paymentId: 'pay_ONE' }), { eventId: 'evt_a' });
  await send(env, charged(sub, { paymentId: 'pay_ONE' }), { eventId: 'evt_b' });
  assert.equal(rows(env, 'SELECT * FROM payments').length, 1);
  assert.equal(subRow(env).paid_count, 1);
});

test('a late, older charge event can never shorten access', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub, { paymentId: 'pay_M2', currentEnd: NOW + 2 * MONTH, createdAt: NOW + MONTH, paidCount: 2 }));
  await send(env, charged(sub, { paymentId: 'pay_M1', currentEnd: NOW + MONTH, createdAt: NOW, paidCount: 1 }));
  assert.equal(subRow(env).access_until, NOW + 2 * MONTH);
  assert.equal(subRow(env).paid_count, 2);
  assert.equal(rows(env, 'SELECT * FROM payments').length, 2); // history is still complete
});

test('out-of-order status events: a stale "pending" cannot override a newer "halted"', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub));
  await send(env, subscriptionEvent('subscription.halted', sub, { createdAt: NOW + 10 }));
  await send(env, subscriptionEvent('subscription.pending', sub, { createdAt: NOW + 5 }));
  assert.equal(subRow(env).status, 'halted');
});

test('a late "activated" cannot revive a cancelled subscription', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub, { createdAt: NOW + 1 }));
  await send(env, subscriptionEvent('subscription.cancelled', sub, { createdAt: NOW + 50 }));
  await send(env, subscriptionEvent('subscription.activated', sub, { createdAt: NOW + 2 }));
  assert.equal(subRow(env).status, 'cancelled');
});

/* ───────────────────────────── payment failure scenarios ───────────────────────── */

test('a renewal charge fails: member keeps the month they paid for, then loses access', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub, { currentEnd: NOW + MONTH }));

  await send(env, paymentFailed(sub, { paymentId: 'pay_FAIL1', createdAt: NOW + MONTH }));
  await send(env, subscriptionEvent('subscription.pending', sub, { createdAt: NOW + MONTH }));

  assert.equal(subRow(env).status, 'past_due');
  assert.equal((await accessAt(env, sub, NOW + MONTH - 1)).active, true);   // still inside the paid month
  assert.equal((await accessAt(env, sub, NOW + MONTH + 1)).active, false);  // renewal not collected
});

test('a failed payment is recorded with its reason and does not change access', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub));
  const before = subRow(env);

  const out = await send(env, paymentFailed(sub, { paymentId: 'pay_FAIL2' }));
  assert.equal(out.result, 'failed_payment_recorded');
  const p = row(env, "SELECT * FROM payments WHERE payment_id = 'pay_FAIL2'");
  assert.equal(p.status, 'failed');
  assert.equal(p.error, 'Insufficient balance');
  assert.deepEqual(subRow(env), before);
});

test('retry succeeds after a failure: back to active with extended access', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub, { paymentId: 'pay_M1', currentEnd: NOW + MONTH }));
  await send(env, paymentFailed(sub, { paymentId: 'pay_F', createdAt: NOW + MONTH }));
  await send(env, subscriptionEvent('subscription.pending', sub, { createdAt: NOW + MONTH }));
  await send(env, charged(sub, { paymentId: 'pay_RETRY', currentEnd: NOW + 2 * MONTH, createdAt: NOW + MONTH + DAY, paidCount: 2 }));

  assert.deepEqual(subRow(env), { status: 'active', access_until: NOW + 2 * MONTH, paid_count: 2 });
  assert.equal((await accessAt(env, sub, NOW + MONTH + 2 * DAY)).active, true);
  assert.equal(rows(env, "SELECT * FROM payments WHERE status = 'failed'").length, 1);
});

test('every retry fails: subscription is halted and the member is inactive', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub, { currentEnd: NOW + MONTH }));
  await send(env, subscriptionEvent('subscription.pending', sub, { createdAt: NOW + MONTH }));
  await send(env, subscriptionEvent('subscription.halted', sub, { createdAt: NOW + MONTH + 5 * DAY }));
  assert.equal(subRow(env).status, 'halted');
  assert.equal((await accessAt(env, sub, NOW + MONTH + 6 * DAY)).active, false);
});

test('a halted member who pays later (new charge) becomes active again', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub, { currentEnd: NOW + MONTH }));
  await send(env, subscriptionEvent('subscription.halted', sub, { createdAt: NOW + MONTH + 5 * DAY }));
  await send(env, charged(sub, { paymentId: 'pay_BACK', currentEnd: NOW + 3 * MONTH, createdAt: NOW + MONTH + 10 * DAY, paidCount: 2 }));
  assert.equal(subRow(env).status, 'active');
  assert.equal((await accessAt(env, sub, NOW + MONTH + 11 * DAY)).active, true);
});

test('the very first payment fails: the member never gets access', async () => {
  const { env, sub } = await setup();
  await send(env, subscriptionEvent('subscription.authenticated', sub, { createdAt: NOW }));
  await send(env, paymentFailed(sub, { paymentId: 'pay_NOFIRST', createdAt: NOW + 1 }));
  await send(env, subscriptionEvent('subscription.pending', sub, { createdAt: NOW + 2 }));

  assert.equal(subRow(env).access_until, 0);
  assert.equal((await accessAt(env, sub, NOW + 10)).active, false);
  assert.equal(rows(env, "SELECT * FROM payments WHERE status = 'captured'").length, 0);
});

/* ───────────────────────────── cancel, pause, complete ─────────────────────────── */

test('cancelled: access continues to the end of the paid month, then stops', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub, { currentEnd: NOW + MONTH }));
  await send(env, subscriptionEvent('subscription.cancelled', sub, { createdAt: NOW + 3 * DAY }));
  assert.equal(subRow(env).status, 'cancelled');
  assert.equal((await accessAt(env, sub, NOW + 10 * DAY)).active, true);
  assert.equal((await accessAt(env, sub, NOW + MONTH + 1)).active, false);
});

test('paused then resumed', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub, { currentEnd: NOW + MONTH }));
  await send(env, subscriptionEvent('subscription.paused', sub, { createdAt: NOW + DAY }));
  assert.equal(subRow(env).status, 'paused');
  await send(env, subscriptionEvent('subscription.resumed', sub, { createdAt: NOW + 2 * DAY }));
  assert.equal(subRow(env).status, 'active');
});

test('completed (all billing cycles used)', async () => {
  const { env, sub } = await setup();
  await send(env, charged(sub, { currentEnd: NOW + MONTH }));
  await send(env, subscriptionEvent('subscription.completed', sub, { createdAt: NOW + MONTH }));
  assert.equal(subRow(env).status, 'completed');
  assert.equal((await accessAt(env, sub, NOW + MONTH + 1)).active, false);
});

/* ──────────────────────────── odd and hostile input ────────────────────────────── */

test('an event for a subscription we never created is acknowledged and ignored', async () => {
  const { env } = await setup();
  const out = await send(env, charged('sub_STRANGER00001'));
  assert.equal(out.http, 200);
  assert.equal(out.result, 'unknown_subscription');
  assert.equal(rows(env, 'SELECT * FROM payments').length, 0);
});

test('a failed payment for an unknown subscription is ignored', async () => {
  const { env } = await setup();
  const out = await send(env, paymentFailed('sub_STRANGER00001'));
  assert.equal(out.http, 200);
  assert.equal(rows(env, 'SELECT * FROM payments').length, 0);
});

test('event types we do not use are acknowledged and ignored', async () => {
  const { env } = await setup();
  const out = await send(env, { event: 'payment.captured', created_at: NOW, payload: {} });
  assert.equal(out.http, 200);
  assert.equal(out.result, 'ignored');
});

test('a charge that carries no billing period end cannot grant access', async () => {
  const { env, sub } = await setup();
  const evt = charged(sub);
  evt.payload.subscription.entity.current_end = null;
  const out = await send(env, evt);
  assert.equal(out.http, 200);
  assert.equal(subRow(env).access_until, 0);
});

/* ─────────────────────────────── infrastructure failure ────────────────────────── */

test('database outage: webhook answers 500 so Razorpay retries, and the retry then succeeds', async () => {
  const { env, sub } = await setup();
  const evt = charged(sub);

  env.DB.failWhen(/UPDATE subscriptions|INSERT OR IGNORE INTO payments/);
  const failed = await send(env, evt, { eventId: 'evt_retry' });
  assert.equal(failed.http, 500);
  assert.equal(subRow(env).access_until, 0);
  assert.equal(rows(env, 'SELECT * FROM webhook_events').length, 0); // not marked as done

  env.DB.heal();
  const retried = await send(env, evt, { eventId: 'evt_retry' });
  assert.equal(retried.http, 200);
  assert.equal(subRow(env).access_until, NOW + MONTH);
  assert.equal(rows(env, 'SELECT * FROM payments').length, 1);
});

test('a half-applied charge rolls back: payment row and access change together or not at all', async () => {
  const { env, sub } = await setup();
  env.DB.failWhen(/UPDATE subscriptions/); // payment insert succeeds, status update fails
  const out = await send(env, charged(sub, { paymentId: 'pay_ATOMIC' }));
  assert.equal(out.http, 500);
  assert.equal(rows(env, 'SELECT * FROM payments').length, 0);
});
