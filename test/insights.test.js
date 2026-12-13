import test from 'node:test';
import assert from 'node:assert/strict';
import * as eh from './api/events.js';
import { buildInsights } from '../functions/_lib/reports/insights.js';
import { hmacHex } from '../functions/_lib/razorpay/signatures.js';
import { makeEnv, jsonRequest, NOW, DAY, SECRETS } from './helpers.js';

const TOKEN = { authorization: `Bearer ${SECRETS.ADMIN_TOKEN}` };
const START = NOW + 7 * DAY;
const newEnv = () => makeEnv({ RESEND_API_KEY: 're_test_key' });

function fakeNet() {
  let n = 0;
  const reply = (s, d) => new Response(JSON.stringify(d), { status: s });
  return async (url) => {
    if (url.endsWith('/v1/orders')) { n += 1; return reply(200, { id: `order_TEST${String(n).padStart(6, '0')}`, status: 'created' }); }
    if (url === 'https://api.resend.com/emails') return reply(200, { id: 'em_1' });
    return reply(404, {});
  };
}

const EVENT = {
  slug: 'run-rave', title: 'Run Rave', description: '5K', location_name: 'PCMC',
  starts_at: START, ticket_types: [{ name: 'Standard', price_rupees: 300 }], capacity: 20, max_per_order: 4, status: 'published',
};

async function createEvent(env, over = {}) {
  const request = new Request('https://x/api/admin/events', { method: 'POST', headers: { 'content-type': 'application/json', ...TOKEN }, body: JSON.stringify({ ...EVENT, ...over }) });
  return (await eh.handleAdminEventSave({ request, env, params: {}, now: NOW })).status;
}
async function checkout(env, net, body) {
  const res = await eh.handleCheckout({ request: jsonRequest('https://x/api/events/run-rave/checkout', body), env, params: { slug: 'run-rave' }, fetchFn: net, now: NOW });
  return { http: res.status, ...(await res.json()) };
}
async function verify(env, net, orderId, paymentId = 'pay_T1') {
  const body = { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: await hmacHex(SECRETS.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`) };
  const res = await eh.handleOrderVerify({ request: jsonRequest('https://x/api/orders/verify', body), env, fetchFn: net, now: NOW });
  return { http: res.status, ...(await res.json()) };
}
async function scan(env, code) {
  const res = await eh.handleAdminScan({ request: new Request('https://x/api/admin/scan', { method: 'POST', headers: { 'content-type': 'application/json', ...TOKEN }, body: JSON.stringify({ code, event_slug: 'run-rave' }) }), env, now: NOW });
  return (await res.json()).result;
}

test('insights totals reflect a paid, partly-attended run', async () => {
  const env = newEnv();
  const net = fakeNet();
  await createEvent(env, { coupons: [{ code: 'PRIYA20', kind: 'percent', value: 20 }] });

  const out = await checkout(env, net, { name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210', items: [{ id: 't1', quantity: 2 }], coupon: 'priya20' });
  const done = await verify(env, net, out.order_id);
  assert.equal(await scan(env, done.tickets[0].code), 'ok'); // one of the two shows up

  const d = await buildInsights(env.DB, NOW);
  assert.equal(d.totals.ticket_revenue, 48000);     // 2×₹300 − 20%
  assert.equal(d.totals.bookings, 1);
  assert.equal(d.totals.tickets_sold, 2);
  assert.equal(d.totals.checked_in, 1);
  assert.equal(d.totals.attendance_rate, 50);
  assert.equal(d.totals.coupon_discount, 12000);
  assert.equal(d.totals.membership_revenue, 0);

  // per-run row
  assert.equal(d.runs.length, 1);
  assert.equal(d.runs[0].sold, 2);
  assert.equal(d.runs[0].checked_in, 1);
  assert.equal(d.runs[0].revenue, 48000);

  // coupon performance
  const c = d.coupons.find((x) => x.code === 'PRIYA20');
  assert.equal(c.used_count, 1);
  assert.equal(c.discount_given, 12000);

  // daily chart: 14 continuous buckets, today's holds the 2 tickets
  assert.equal(d.sales_by_day.length, 14);
  assert.equal(d.sales_by_day[13].tickets, 2);
  assert.equal(d.sales_by_day[13].revenue, 48000);
});

test('empty database yields zeroed totals, not errors', async () => {
  const d = await buildInsights(newEnv().DB, NOW);
  assert.equal(d.totals.total_revenue, 0);
  assert.equal(d.totals.tickets_sold, 0);
  assert.equal(d.totals.attendance_rate, 0);
  assert.equal(d.runs.length, 0);
  assert.equal(d.sales_by_day.length, 14);
});
