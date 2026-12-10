import test from 'node:test';
import assert from 'node:assert/strict';
import * as handlers from './api/membership.js';
import {
  makeEnv, jsonRequest, fakeRazorpay, signedCheckout, enroll, webhookRequest, charged,
  NOW, MONTH, SECRETS,
} from './helpers.js';

const row = (env, sql, ...p) => env.DB.raw.prepare(sql).get(...p);
const rows = (env, sql, ...p) => env.DB.raw.prepare(sql).all(...p);

/* ─────────────────────────────── /api/subscribe ─────────────────────────────── */

test('subscribe: creates a Razorpay subscription, stores it, and returns checkout details', async () => {
  const env = makeEnv(); const rz = fakeRazorpay();
  const out = await enroll(env, handlers, rz);

  assert.equal(out.status, 200);
  assert.equal(out.subscription_id, 'sub_TEST000001');
  assert.equal(out.key_id, SECRETS.RAZORPAY_KEY_ID);
  assert.deepEqual(out.prefill, { name: 'Asha Rao', email: 'asha@example.com', contact: '+919876543210' });

  const call = rz.calls[0];
  assert.equal(call.body.plan_id, 'plan_test_599');
  assert.equal(call.body.total_count, 120);
  assert.equal(call.body.customer_notify, 1);
  assert.equal(call.auth, `Basic ${btoa('rzp_test_key:test_key_secret_123')}`);

  assert.equal(row(env, 'SELECT status, access_until FROM subscriptions').status, 'created');
  assert.equal(row(env, 'SELECT access_until FROM subscriptions').access_until, 0);
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM members').n, 1);
});

test('subscribe: never leaks the Razorpay secret or webhook secret', async () => {
  const env = makeEnv();
  const res = await handlers.handleSubscribe({
    request: jsonRequest('https://x/api/subscribe', { name: 'Asha Rao', email: 'a@b.co', phone: '9876543210' }),
    env, fetchFn: fakeRazorpay(), now: NOW,
  });
  const text = await res.text();
  assert.ok(!text.includes(SECRETS.RAZORPAY_KEY_SECRET));
  assert.ok(!text.includes(SECRETS.RAZORPAY_WEBHOOK_SECRET));
  assert.ok(!text.includes(SECRETS.ADMIN_TOKEN));
});

test('subscribe: rejects bad details without calling Razorpay', async () => {
  const env = makeEnv(); const rz = fakeRazorpay();
  const out = await enroll(env, handlers, rz, { name: 'A', email: 'bad', phone: '123' });
  assert.equal(out.status, 400);
  assert.deepEqual(Object.keys(out.fields).sort(), ['email', 'name', 'phone']);
  assert.equal(rz.calls.length, 0);
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM members').n, 0);
});

test('subscribe: rejects malformed, non-object and oversized bodies', async () => {
  const env = makeEnv(); const rz = fakeRazorpay();
  for (const body of ['not json', '[1,2]', 'null', JSON.stringify({ name: 'x'.repeat(20000) })]) {
    const res = await handlers.handleSubscribe({ request: jsonRequest('https://x', body), env, fetchFn: rz, now: NOW });
    assert.equal(res.status, 400, body.slice(0, 20));
  }
  assert.equal(rz.calls.length, 0);
});

test('subscribe: answers 503 when payments are not configured', async () => {
  const env = makeEnv({ RAZORPAY_PLAN_ID: undefined });
  const out = await enroll(env, handlers, fakeRazorpay());
  assert.equal(out.status, 503);
});

test('subscribe: retrying within 30 minutes reuses the same unpaid subscription', async () => {
  const env = makeEnv(); const rz = fakeRazorpay();
  const a = await enroll(env, handlers, rz);
  const b = await enroll(env, handlers, rz, { phone: '+91 98765-43210', now: NOW + 600 });
  assert.equal(a.subscription_id, b.subscription_id);
  assert.equal(rz.calls.filter((c) => c.method === 'POST').length, 1);
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM members').n, 1);
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM subscriptions').n, 1);
});

test('subscribe: an old abandoned attempt is replaced by a fresh subscription', async () => {
  const env = makeEnv(); const rz = fakeRazorpay();
  const a = await enroll(env, handlers, rz);
  const b = await enroll(env, handlers, rz, { now: NOW + 31 * 60 });
  assert.notEqual(a.subscription_id, b.subscription_id);
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM subscriptions').n, 2);
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM members').n, 1);
});

test('subscribe: Razorpay outage returns a generic error (no internal reason) and stores no subscription', async () => {
  const env = makeEnv();
  const out = await enroll(env, handlers, fakeRazorpay({ createFails: true }));
  assert.equal(out.status, 500);
  assert.equal(out.detail, undefined);
  assert.ok(!JSON.stringify(out).includes('Razorpay is down'));
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM subscriptions').n, 0);
});

test('subscribe: an already-active member gets 409 and their record is not overwritten', async () => {
  const env = makeEnv(); const rz = fakeRazorpay();
  const a = await enroll(env, handlers, rz);
  await handlers.handleWebhook({ request: await webhookRequest(charged(a.subscription_id)), env, now: NOW });

  const again = await enroll(env, handlers, rz, { name: 'Someone Else', email: 'other@example.com', now: NOW + 100 });
  assert.equal(again.status, 409);
  assert.equal(again.code, 'ALREADY_ACTIVE');
  const m = row(env, 'SELECT name, email FROM members');
  assert.equal(m.name, 'Asha Rao');
  assert.equal(m.email, 'asha@example.com');
  assert.equal(rz.calls.filter((c) => c.method === 'POST').length, 1);
});

test('subscribe: a lapsed member can rejoin, with a new subscription and refreshed details', async () => {
  const env = makeEnv(); const rz = fakeRazorpay();
  const a = await enroll(env, handlers, rz);
  await handlers.handleWebhook({ request: await webhookRequest(charged(a.subscription_id)), env, now: NOW });

  const later = NOW + MONTH + 86_400; // paid month is over
  const b = await enroll(env, handlers, rz, { name: 'Asha R', now: later });
  assert.equal(b.status, 200);
  assert.notEqual(b.subscription_id, a.subscription_id);
  assert.equal(row(env, 'SELECT name FROM members').name, 'Asha R');
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM members').n, 1);
});

/* ──────────────────────────────── /api/verify ───────────────────────────────── */

async function verify(env, rz, body, now = NOW) {
  const res = await handlers.handleVerify({ request: jsonRequest('https://x/api/verify', body), env, fetchFn: rz, now });
  return { http: res.status, ...(await res.json()) };
}

test('verify: a paid checkout is confirmed with Razorpay and grants access', async () => {
  const env = makeEnv();
  const rz = fakeRazorpay({ subscriptionState: { status: 'active', paid_count: 1, current_end: NOW + MONTH } });
  const { subscription_id } = await enroll(env, handlers, rz);

  const out = await verify(env, rz, await signedCheckout(subscription_id), NOW);
  assert.equal(out.http, 200);
  assert.equal(out.active, true);
  assert.equal(out.status, 'active');
  assert.equal(row(env, 'SELECT status, access_until, paid_count FROM subscriptions').access_until, NOW + MONTH);
});

test('verify: valid signature but charge not confirmed yet means authenticated, not active', async () => {
  const env = makeEnv();
  const rz = fakeRazorpay({ subscriptionState: { status: 'authenticated', paid_count: 0, current_end: null } });
  const { subscription_id } = await enroll(env, handlers, rz);

  const out = await verify(env, rz, await signedCheckout(subscription_id));
  assert.equal(out.ok, true);
  assert.equal(out.active, false);
  assert.equal(out.status, 'authenticated');
  assert.equal(row(env, 'SELECT access_until FROM subscriptions').access_until, 0);
});

test('verify: if Razorpay cannot be reached, the member is not granted access', async () => {
  const env = makeEnv();
  const rz = fakeRazorpay({ getFails: true });
  const { subscription_id } = await enroll(env, handlers, rz);

  const out = await verify(env, rz, await signedCheckout(subscription_id));
  assert.equal(out.ok, true);
  assert.equal(out.active, false);
  assert.equal(row(env, 'SELECT access_until FROM subscriptions').access_until, 0);
});

test('verify: forged, wrong-secret, swapped-id and incomplete requests are rejected and change nothing', async () => {
  const env = makeEnv();
  const rz = fakeRazorpay({ subscriptionState: { status: 'active', paid_count: 1, current_end: NOW + MONTH } });
  const { subscription_id } = await enroll(env, handlers, rz);
  const good = await signedCheckout(subscription_id);

  const bads = [
    { ...good, razorpay_signature: 'deadbeef' },
    await signedCheckout(subscription_id, 'pay_TEST1', 'attacker-secret'),
    { ...good, razorpay_payment_id: 'pay_OTHER' },
    { razorpay_subscription_id: subscription_id },
    {},
  ];
  for (const bad of bads) {
    const out = await verify(env, rz, bad);
    assert.equal(out.http, 400);
  }
  const s = row(env, 'SELECT status, access_until FROM subscriptions');
  assert.equal(s.status, 'created');
  assert.equal(s.access_until, 0);
});

test('verify: a correctly signed id we never issued is a 404', async () => {
  const env = makeEnv(); const rz = fakeRazorpay();
  const out = await verify(env, rz, await signedCheckout('sub_NEVERISSUED1'));
  assert.equal(out.http, 404);
});

test('verify: submitting the same success twice is harmless', async () => {
  const env = makeEnv();
  const rz = fakeRazorpay({ subscriptionState: { status: 'active', paid_count: 1, current_end: NOW + MONTH } });
  const { subscription_id } = await enroll(env, handlers, rz);
  const body = await signedCheckout(subscription_id);
  await verify(env, rz, body);
  const second = await verify(env, rz, body);
  assert.equal(second.active, true);
  assert.equal(rows(env, 'SELECT * FROM subscriptions').length, 1);
  assert.equal(row(env, 'SELECT access_until FROM subscriptions').access_until, NOW + MONTH);
});

/* ──────────────────────────────── /api/status ───────────────────────────────── */

const status = async (env, id, now = NOW) => {
  const res = await handlers.handleStatus({ request: new Request(`https://x/api/status?subscription_id=${id}`), env, now });
  return { http: res.status, ...(await res.json()) };
};

test('status: reports only status and active, and validates the id', async () => {
  const env = makeEnv(); const rz = fakeRazorpay();
  const { subscription_id } = await enroll(env, handlers, rz);

  const s = await status(env, subscription_id);
  assert.deepEqual(s, { http: 200, status: 'created', active: false, days_left: 0, sundays_left: [] });
  assert.equal((await status(env, 'sub_DOESNOTEXIST1')).http, 404);
  assert.equal((await status(env, 'garbage')).http, 400);
  assert.equal((await status(env, "sub_x'%20OR%201=1")).http, 400);
});

/* ───────────── pasted settings with stray spaces/newlines must still work ───────────── */

test('settings pasted with trailing spaces or newlines are trimmed and still work', async () => {
  const padded = {};
  for (const k of Object.keys(SECRETS)) padded[k] = `\n${SECRETS[k]} \n`;
  const env = makeEnv(padded);
  const rz = fakeRazorpay();

  const out = await enroll(env, handlers, rz);
  assert.equal(out.status, 200);
  assert.equal(out.key_id, SECRETS.RAZORPAY_KEY_ID);                 // trimmed in the response too
  assert.equal(rz.calls[0].body.plan_id, SECRETS.RAZORPAY_PLAN_ID);  // plan id trimmed
  assert.equal(rz.calls[0].auth, `Basic ${btoa(`${SECRETS.RAZORPAY_KEY_ID}:${SECRETS.RAZORPAY_KEY_SECRET}`)}`);

  const verified = await handlers.handleVerify({
    request: jsonRequest('https://x/api/verify', await signedCheckout(out.subscription_id)),
    env, fetchFn: rz, now: NOW,
  });
  assert.equal(verified.status, 200);                                 // checkout signature uses trimmed secret

  const hook = await handlers.handleWebhook({ request: await webhookRequest(charged(out.subscription_id)), env, now: NOW });
  assert.equal(hook.status, 200);                                     // webhook signature uses trimmed secret

  const admin = await handlers.handleAdminMembers({
    request: new Request('https://x/api/admin/members', { headers: { authorization: `Bearer ${SECRETS.ADMIN_TOKEN}` } }),
    env, now: NOW,
  });
  assert.equal(admin.status, 200);                                    // admin token trimmed
});
