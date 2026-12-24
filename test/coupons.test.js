import test from 'node:test';
import assert from 'node:assert/strict';
import * as eh from './api/events.js';
import { validateCoupons, couponDiscount, couponUsable, normalizeCode } from '../functions/_lib/events/coupons.js';
import { makeEnv, jsonRequest, NOW, DAY, SECRETS } from './helpers.js';

const START = NOW + 7 * DAY;
const TOKEN = { authorization: `Bearer ${SECRETS.ADMIN_TOKEN}` };

const rowsOf = (env, sql, ...p) => env.DB.raw.prepare(sql).all(...p).map((r) => ({ ...r }));
const oneRow = (env, sql, ...p) => { const r = env.DB.raw.prepare(sql).get(...p); return r ? { ...r } : null; };

const EVENT = {
  slug: 'run-rave', title: 'Run Rave', description: 'A sunrise 5K.', location_name: 'PCMC, Pune',
  starts_at: START, ticket_types: [{ name: 'Standard', price_rupees: 300 }], capacity: 50, max_per_order: 4, status: 'published',
};
const newEnv = (extra = {}) => makeEnv({ RESEND_API_KEY: 're_test_key', ...extra });

function fakeNet() {
  let n = 0;
  const reply = (s, d) => new Response(JSON.stringify(d), { status: s });
  const fn = async (url, init = {}) => {
    if (url.endsWith('/v1/orders')) { n += 1; return reply(200, { id: `order_TEST${String(n).padStart(6, '0')}`, status: 'created' }); }
    if (url === 'https://api.resend.com/emails') return reply(200, { id: 'em_1' });
    return reply(404, {});
  };
  return fn;
}

async function admin(env, method, path, body, { params = {}, fetchFn } = {}) {
  const request = new Request(`https://x${path}`, { method, headers: { 'content-type': 'application/json', ...TOKEN }, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await (method === 'GET' ? eh.handleAdminEventsList : eh.handleAdminEventSave)({ request, env, params, now: NOW, fetchFn });
  return { http: res.status, ...(await res.json()) };
}
const createEvent = (env, over = {}) => admin(env, 'POST', '/api/admin/events', { ...EVENT, ...over });
const editEvent = (env, body) => admin(env, 'PUT', '/api/admin/events/run-rave', body, { params: { slug: 'run-rave' } });

async function checkout(env, net, body, now = NOW) {
  const res = await eh.handleCheckout({ request: jsonRequest('https://x/api/events/run-rave/checkout', body), env, params: { slug: 'run-rave' }, fetchFn: net, now });
  return { http: res.status, ...(await res.json()) };
}
async function preview(env, body) {
  const res = await eh.handleCouponPreview({ request: jsonRequest('https://x/api/events/run-rave/coupon', body), env, params: { slug: 'run-rave' }, now: NOW });
  return { http: res.status, ...(await res.json()) };
}
async function verify(env, net, orderId, paymentId = 'pay_T1') {
  const { hmacHex } = await import('../functions/_lib/razorpay/signatures.js');
  const body = { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: await hmacHex(SECRETS.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`) };
  const res = await eh.handleOrderVerify({ request: jsonRequest('https://x/api/orders/verify', body), env, fetchFn: net, now: NOW });
  return { http: res.status, ...(await res.json()) };
}
const buyer = (over = {}) => ({ name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210', quantity: 1, ...over });

/* ───────────────────────── pure helpers ───────────────────────── */

test('normalizeCode uppercases and trims', () => {
  assert.equal(normalizeCode('  priya20 '), 'PRIYA20');
  assert.equal(normalizeCode(null), '');
});

test('couponDiscount: percent floors, flat caps, never exceeds subtotal', () => {
  assert.equal(couponDiscount({ kind: 'percent', value: 20 }, 30000), 6000);
  assert.equal(couponDiscount({ kind: 'percent', value: 33 }, 10000), 3300);
  assert.equal(couponDiscount({ kind: 'percent', value: 15 }, 999), 149); // floored
  assert.equal(couponDiscount({ kind: 'flat', value: 10000 }, 30000), 10000);
  assert.equal(couponDiscount({ kind: 'flat', value: 50000 }, 30000), 30000); // capped at subtotal
  assert.equal(couponDiscount({ kind: 'percent', value: 50 }, 0), 0);
  assert.equal(couponDiscount(null, 30000), 0);
});

test('couponUsable respects active flag and usage cap', () => {
  assert.equal(couponUsable({ active: 1, max_uses: 0, used_count: 999 }), true); // 0 = unlimited
  assert.equal(couponUsable({ active: 1, max_uses: 10, used_count: 9 }), true);
  assert.equal(couponUsable({ active: 1, max_uses: 10, used_count: 10 }), false);
  assert.equal(couponUsable({ active: 0, max_uses: 0, used_count: 0 }), false);
  assert.equal(couponUsable(null), false);
});

test('validateCoupons: converts flat rupees to paise, keeps percent, rejects bad input', () => {
  const ok = validateCoupons([
    { code: 'priya20', kind: 'percent', value: 20, max_uses: 50, label: 'Priya' },
    { code: 'FLAT100', kind: 'flat', value: 100 },
  ]);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value[0], { code: 'PRIYA20', kind: 'percent', value: 20, max_uses: 50, label: 'Priya', active: 1 });
  assert.deepEqual(ok.value[1], { code: 'FLAT100', kind: 'flat', value: 10000, max_uses: 0, label: null, active: 1 });

  assert.equal(validateCoupons(undefined).value, null); // not provided → unchanged
  assert.equal(validateCoupons([{ code: 'x', kind: 'percent', value: 10 }]).ok, false); // too short
  assert.equal(validateCoupons([{ code: 'AB', kind: 'percent', value: 0 }]).ok, false); // percent out of range
  assert.equal(validateCoupons([{ code: 'AB', kind: 'percent', value: 101 }]).ok, false);
  assert.equal(validateCoupons([{ code: 'AB', kind: 'percent', value: 10 }, { code: 'ab', kind: 'flat', value: 5 }]).ok, false); // duplicate
});

/* ───────────────────────── admin storage ───────────────────────── */

test('admin save stores coupons and returns them; edit preserves used_count', async () => {
  const env = newEnv();
  const created = await createEvent(env, { coupons: [{ code: 'PRIYA20', kind: 'percent', value: 20, max_uses: 50, label: 'Priya' }] });
  assert.equal(created.http, 201);
  assert.equal(created.event.coupons.length, 1);
  assert.deepEqual(created.event.coupons[0], { code: 'PRIYA20', kind: 'percent', value: 20, max_uses: 50, used_count: 0, label: 'Priya', active: true });

  // Simulate a redemption, then edit the run (keeping the coupon) — used_count must survive.
  env.DB.raw.prepare("UPDATE coupons SET used_count = 3 WHERE code = 'PRIYA20'").run();
  const edited = await editEvent(env, { coupons: [{ code: 'PRIYA20', kind: 'percent', value: 25, max_uses: 50, label: 'Priya' }, { code: 'FLAT50', kind: 'flat', value: 50 }] });
  assert.equal(edited.http, 200);
  const priya = edited.event.coupons.find((c) => c.code === 'PRIYA20');
  assert.equal(priya.used_count, 3);
  assert.equal(priya.value, 25);
  assert.equal(edited.event.coupons.find((c) => c.code === 'FLAT50').value, 50); // shown back in rupees

  // Flat coupon stored as paise.
  assert.equal(oneRow(env, "SELECT value FROM coupons WHERE code = 'FLAT50'").value, 5000);
});

test('admin save rejects a bad coupon with a fields.coupons message', async () => {
  const env = newEnv();
  const r = await createEvent(env, { coupons: [{ code: 'AB', kind: 'percent', value: 500 }] });
  assert.equal(r.http, 400);
  assert.ok(r.fields.coupons);
});

/* ───────────────────────── checkout + preview ───────────────────────── */

test('preview returns the discount for the current basket', async () => {
  const env = newEnv();
  await createEvent(env, { coupons: [{ code: 'PRIYA20', kind: 'percent', value: 20, max_uses: 0 }] });
  const good = await preview(env, { coupon: 'priya20', items: [{ id: 't1', quantity: 2 }] });
  assert.equal(good.valid, true);
  assert.equal(good.discount, 12000); // 20% of 2×₹300
  const bad = await preview(env, { coupon: 'NOPE', items: [{ id: 't1', quantity: 1 }] });
  assert.equal(bad.valid, false);
});

test('checkout applies a coupon, charges the discounted amount, and counts the use only on payment', async () => {
  const env = newEnv();
  const net = fakeNet();
  await createEvent(env, { coupons: [{ code: 'PRIYA20', kind: 'percent', value: 20, max_uses: 5 }] });

  const out = await checkout(env, net, buyer({ quantity: 2, coupon: 'priya20' }));
  assert.equal(out.http, 200);
  assert.equal(out.amount, 48000);      // 2×₹300 = ₹600, minus 20% = ₹480
  assert.equal(out.coupon, 'PRIYA20');
  assert.equal(out.discount, 12000);
  assert.equal(oneRow(env, "SELECT used_count FROM coupons WHERE code = 'PRIYA20'").used_count, 0); // not yet paid

  await verify(env, net, out.order_id);
  assert.equal(oneRow(env, "SELECT used_count FROM coupons WHERE code = 'PRIYA20'").used_count, 1);
  // Verifying again (e.g. the webhook) must not double-count.
  await verify(env, net, out.order_id);
  assert.equal(oneRow(env, "SELECT used_count FROM coupons WHERE code = 'PRIYA20'").used_count, 1);
});

test('checkout rejects an invalid or used-up coupon with BAD_COUPON', async () => {
  const env = newEnv();
  const net = fakeNet();
  await createEvent(env, { coupons: [{ code: 'ONESHOT', kind: 'flat', value: 100, max_uses: 1 }] });

  const bad = await checkout(env, net, buyer({ coupon: 'WRONG' }));
  assert.equal(bad.http, 400);
  assert.equal(bad.code, 'BAD_COUPON');

  // Use up the single allowed redemption.
  const first = await checkout(env, net, buyer({ coupon: 'ONESHOT' }));
  await verify(env, net, first.order_id);
  const second = await checkout(env, net, buyer({ phone: '9000000000', coupon: 'ONESHOT' }));
  assert.equal(second.http, 400);
  assert.equal(second.code, 'BAD_COUPON');
});

test('a flat coupon can make an order free, issuing tickets immediately', async () => {
  const env = newEnv();
  const net = fakeNet();
  await createEvent(env, { coupons: [{ code: 'FREE300', kind: 'flat', value: 300, max_uses: 0 }] });
  const out = await checkout(env, net, buyer({ quantity: 1, coupon: 'free300' }));
  assert.equal(out.http, 200);
  assert.equal(out.free, true);
  assert.equal(out.tickets.length, 1);
  assert.equal(oneRow(env, "SELECT used_count FROM coupons WHERE code = 'FREE300'").used_count, 1); // free path still counts it
});

/* ───────────────────────── convenience fee ───────────────────────── */

test('the-final-rave: 2% convenience fee goes on top of the price after the coupon', async () => {
  const env = newEnv();
  const net = fakeNet();
  const rave = { slug: 'the-final-rave', ticket_types: [{ name: 'Early bird', price_rupees: 250 }],
    coupons: [{ code: 'UNBOUND10', kind: 'percent', value: 10 }, { code: 'INFLUENCER100', kind: 'percent', value: 100 }] };
  assert.equal((await createEvent(env, rave)).http, 201);
  // Price it during the early-bird window (before 23 Dec 2026), so the stored ₹250 applies and we're checking the fee.
  const DURING_EARLY = Math.floor(Date.parse('2026-12-20T10:00:00+05:30') / 1000);
  const go = async (body) => {
    const res = await eh.handleCheckout({ request: jsonRequest('https://x/api/events/the-final-rave/checkout', body), env, params: { slug: 'the-final-rave' }, fetchFn: net, now: DURING_EARLY });
    return { http: res.status, ...(await res.json()) };
  };

  const plain = await go(buyer());
  assert.equal(plain.amount, 25500);              // ₹250 + ₹5
  assert.equal(plain.fee, 500);

  const ten = await go(buyer({ phone: '9876543211', quantity: 2, coupon: 'unbound10' }));
  assert.equal(ten.amount, 45000 + 900);          // 2 x ₹250 = ₹500, minus 10% = ₹450, plus 2% = ₹459

  const free = await go(buyer({ phone: '9876543212', coupon: 'INFLUENCER100' }));
  assert.equal(free.free, true);                  // fully free: no fee, ticket issued at once
  assert.equal(oneRow(env, "SELECT amount FROM orders WHERE buyer_phone = '9876543212'").amount, 0);

  const pub = await (await eh.handleEventGet({ env, params: { slug: 'the-final-rave' }, now: NOW })).json();
  assert.equal(pub.event.fee_percent, 2);
});

test('the-final-rave: ₹250 right up to the run on 27 Dec, ₹350 only past the cutoff', async () => {
  const env = newEnv();
  const net = fakeNet();
  assert.equal((await createEvent(env, { slug: 'the-final-rave', ticket_types: [{ name: 'Early bird', price_rupees: 250 }] })).http, 201);
  const BEFORE = Math.floor(Date.parse('2026-12-20T10:00:00+05:30') / 1000);
  const EVE = Math.floor(Date.parse('2026-12-26T22:00:00+05:30') / 1000);    // night before the run
  const AFTER = Math.floor(Date.parse('2026-12-27T08:00:00+05:30') / 1000);  // past the cutoff
  const go = async (now, phone) => {
    const res = await eh.handleCheckout({ request: jsonRequest('https://x/api/events/the-final-rave/checkout', buyer({ phone })), env, params: { slug: 'the-final-rave' }, fetchFn: net, now });
    return { http: res.status, ...(await res.json()) };
  };
  assert.equal((await go(BEFORE, '9811111111')).amount, 25500);   // ₹250 + 2%
  assert.equal((await go(EVE, '9833333333')).amount, 25500);      // still ₹250 the night before
  assert.equal((await go(AFTER, '9822222222')).amount, 35700);    // ₹350 + 2%: the switch still works

  // Public view reflects the same prices.
  const view = async (now) => (await (await eh.handleEventGet({ env, params: { slug: 'the-final-rave' }, now })).json()).event;
  const vEarly = await view(EVE);
  assert.equal(vEarly.price_rupees, 250);
  assert.equal(vEarly.early_active, true);
  const vLate = await view(AFTER);
  assert.equal(vLate.price_rupees, 350);
  assert.equal(vLate.early_active, false);
});

test('runs not on the fee list charge no fee', async () => {
  const env = newEnv();
  await createEvent(env);
  const out = await checkout(env, fakeNet(), buyer());
  assert.equal(out.amount, 30000);
  assert.equal(out.fee, 0);
});
