import test from 'node:test';
import assert from 'node:assert/strict';
import * as handlers from './api/membership.js';
import * as eh from './api/events.js';
import * as ah from './api/admin_tools.js';
import * as ev from '../functions/_lib/events/db.js';
import { rateLimit } from '../functions/_lib/shared/security.js';
import { hmacHex } from '../functions/_lib/razorpay/signatures.js';
import { makeEnv, jsonRequest, webhookRequest, fakeRazorpay, NOW, DAY, SECRETS } from './helpers.js';
import { readFileSync, existsSync } from 'node:fs';

const TOKEN = { authorization: `Bearer ${SECRETS.ADMIN_TOKEN}` };
const START = NOW + 7 * DAY;
const row = (env, sql, ...p) => ({ ...env.DB.raw.prepare(sql).get(...p) });
const rows = (env, sql, ...p) => env.DB.raw.prepare(sql).all(...p).map((r) => ({ ...r }));

function net({ orderFails = false } = {}) {
  let n = 0;
  const reply = (status, data) => new Response(JSON.stringify(data), { status });
  return async (url, init = {}) => {
    if (url.endsWith('/v1/orders') && init.method === 'POST') {
      if (orderFails) return reply(400, { error: { description: 'SECRET INTERNAL REASON: amount must be at least INR 1.00' } });
      n += 1; return reply(200, { id: `order_T${String(n).padStart(6, '0')}` });
    }
    if (url === 'https://api.resend.com/emails') return reply(200, { id: 'em' });
    return reply(404, {});
  };
}
async function setup() {
  const env = makeEnv({ RESEND_API_KEY: 're_test', EMAIL_DELAY_MS: '0' });
  const res = await eh.handleAdminEventSave({
    request: jsonRequest('https://x/e', { slug: 'run-rave', title: 'Run Rave', starts_at: START, capacity: 40, max_per_order: 4, status: 'published', ticket_types: [{ name: 'Basic', price_rupees: 200 }] }, TOKEN),
    env, params: {}, now: NOW,
  });
  assert.equal(res.status, 201);
  return env;
}
const ip = (addr) => ({ 'cf-connecting-ip': addr });
const checkout = async (env, fetchFn, over = {}, headers = {}, now = NOW) => {
  const res = await eh.handleCheckout({
    request: jsonRequest('https://x/c', { name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210', items: [{ id: 't1', quantity: 1 }], ...over }, headers),
    env, params: { slug: 'run-rave' }, fetchFn, now,
  });
  return { http: res.status, headers: res.headers, ...(await res.json()) };
};

/* ───────────────────────── safe responses ───────────────────────── */

test('every JSON answer carries the safe headers (no sniffing, no referrer, never cached)', async () => {
  const env = await setup();
  const res = await eh.handleEventsList({ env, now: NOW });
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
  const bad = await checkout(env, net(), { name: '' });
  assert.equal(bad.headers.get('x-content-type-options'), 'nosniff');
});

test('CSV and QR images carry the safe headers too', async () => {
  const env = await setup();
  const csv = await eh.handleAdminAttendees({ request: new Request('https://x/a?format=csv', { headers: TOKEN }), env, params: { slug: 'run-rave' } });
  assert.equal(csv.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(csv.headers.get('cache-control'), 'no-store');
  const o = await checkout(env, net());
  const sig = await hmacHex(SECRETS.RAZORPAY_KEY_SECRET, `${o.order_id}|pay_1`);
  const done = await (await eh.handleOrderVerify({ request: jsonRequest('https://x/v', { razorpay_order_id: o.order_id, razorpay_payment_id: 'pay_1', razorpay_signature: sig }), env, fetchFn: net(), now: NOW })).json();
  const png = await eh.handleTicketQr({ request: new Request('https://x/q'), env, params: { code: done.tickets[0].code }, now: NOW });
  assert.equal(png.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(png.headers.get('content-type'), 'image/png');
});

test('no internal error text from Razorpay is ever shown to the public', async () => {
  const env = await setup();
  const out = await checkout(env, net({ orderFails: true }));
  assert.equal(out.http, 500);
  assert.ok(!JSON.stringify(out).includes('INTERNAL'));
  assert.equal(out.detail, undefined);
});

/* ───────────────────── cross-site and malformed requests ───────────────────── */

test('plain-form and text/plain POSTs (what other websites can send without asking) are refused', async () => {
  const env = await setup();
  const body = JSON.stringify({ name: 'Asha Rao', email: 'a@example.com', phone: '9876543210', items: [{ id: 't1', quantity: 1 }] });
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', '']) {
    const headers = type ? { 'content-type': type } : {};
    const res = await eh.handleCheckout({ request: new Request('https://x/c', { method: 'POST', headers, body }), env, params: { slug: 'run-rave' }, fetchFn: net(), now: NOW });
    assert.equal(res.status, 400, `type "${type}"`);
  }
  assert.equal(rows(env, 'SELECT * FROM orders').length, 0);
  const ok = await checkout(env, net());                              // real JSON still works
  assert.equal(ok.http, 200);
});

test('admin writes also need a JSON content type', async () => {
  const env = await setup();
  const res = await eh.handleAdminEventSave({
    request: new Request('https://x/e', { method: 'POST', headers: { 'content-type': 'text/plain', ...TOKEN }, body: JSON.stringify({ slug: 'hack-run', title: 'Hack', starts_at: START }) }),
    env, params: {}, now: NOW,
  });
  assert.equal(res.status, 400);
  assert.equal(rows(env, "SELECT * FROM events WHERE slug = 'hack-run'").length, 0);
});

test('hostile text in addresses and ids cannot reach the database as commands', async () => {
  const env = await setup();
  const evil = "x'; DROP TABLE orders; --";
  const res = await eh.handleCheckout({ request: jsonRequest('https://x/c', { name: 'A B', email: 'a@b.co', phone: '9876543210', items: [{ id: 't1', quantity: 1 }] }), env, params: { slug: evil }, fetchFn: net(), now: NOW });
  assert.equal(res.status, 404);
  const st = await eh.handleOrderStatus({ request: new Request(`https://x/s?order_id=${encodeURIComponent(evil)}&claim=${'a'.repeat(32)}`), env, now: NOW });
  assert.equal(st.status, 404);
  assert.ok(rows(env, "SELECT name FROM sqlite_master WHERE name = 'orders'").length === 1);
});

test('an oversized webhook is refused before anything is read', async () => {
  const env = await setup();
  const big = 'x'.repeat(1_100_000);
  const res = await handlers.handleWebhook({ request: await webhookRequest(null, { rawBody: big }), env, fetchFn: net(), now: NOW });
  assert.equal(res.status, 413);
});

test('an oversized JSON body is refused', async () => {
  const env = await setup();
  const res = await eh.handleCheckout({ request: jsonRequest('https://x/c', JSON.stringify({ name: 'x'.repeat(40000) })), env, params: { slug: 'run-rave' }, fetchFn: net(), now: NOW });
  assert.equal(res.status, 400);
});

/* ───────────────────────────── slowing abuse ───────────────────────────── */

test('rate limit: one visitor hammering checkout is slowed with a Retry-After; others are unaffected', async () => {
  const env = await setup();
  env.DB.raw.exec('UPDATE events SET capacity = 0');   // unlimited seats, so only the limiter can say no
  const f = net();
  let blocked = null;
  for (let i = 1; i <= 62; i++) {
    const r = await checkout(env, f, { phone: `9${String(100000000 + i)}`, email: `u${i}@example.com` }, ip('203.0.113.7'));
    if (r.http === 429) { blocked = { at: i, r }; break; }
  }
  assert.ok(blocked, 'expected to be limited');
  assert.equal(blocked.at, 61);                                              // the 61st request in ten minutes
  assert.ok(Number(blocked.r.headers.get('retry-after')) >= 1);
  const other = await checkout(env, f, { phone: '9000000099' }, ip('198.51.100.9'));
  assert.equal(other.http, 200);                                             // a different visitor is fine
});

test('rate limit: the count resets when the time window passes', async () => {
  const env = makeEnv();
  const req = new Request('https://x/', { headers: ip('203.0.113.7') });
  for (let i = 0; i < 3; i++) assert.equal((await rateLimit(env.DB, 'demo', req, 3, 600, NOW)).allowed, true);
  const fourth = await rateLimit(env.DB, 'demo', req, 3, 600, NOW);
  assert.equal(fourth.allowed, false);
  assert.ok(fourth.retryAfter > 0 && fourth.retryAfter <= 600);
  assert.equal((await rateLimit(env.DB, 'demo', req, 3, 600, NOW + 600)).allowed, true);   // next window
});

test('rate limit: if the counter table is broken, customers can still buy (it fails open)', async () => {
  const env = await setup();
  env.DB.raw.exec('DROP TABLE rate_limits');
  const r = await checkout(env, net(), {}, ip('203.0.113.7'));
  assert.equal(r.http, 200);
});

test('membership sign-up is rate limited per visitor too', async () => {
  const env = makeEnv();
  const f = fakeRazorpay();
  let last = 0;
  for (let i = 1; i <= 32; i++) {
    const res = await handlers.handleSubscribe({ request: jsonRequest('https://x/s', { name: 'Asha Rao', email: 'a@example.com', phone: `9${String(200000000 + i)}` }, ip('203.0.113.7')), env, fetchFn: f, now: NOW });
    last = res.status;
    if (res.status === 429) { assert.equal(i, 31); break; }
  }
  assert.equal(last, 429);
});

test('admin code guessing: ten wrong tries in 15 minutes are slowed, and the real admin is never locked out', async () => {
  const env = await setup();
  const call = (headers) => eh.handleAdminEventsList({ request: new Request('https://x/a', { headers: { ...ip('203.0.113.50'), ...headers } }), env });
  const statuses = [];
  for (let i = 0; i < 12; i++) statuses.push((await call({ authorization: `Bearer guess-number-${i}-xxxxxxxxxx` })).status);
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
  assert.deepEqual(statuses.slice(10), [429, 429]);
  assert.equal((await call(TOKEN)).status, 200);                               // the right code still works, from the same address
  const elsewhere = await eh.handleAdminEventsList({ request: new Request('https://x/a', { headers: { ...ip('198.51.100.1'), authorization: 'Bearer nope-nope-nope-nope-1' } }), env });
  assert.equal(elsewhere.status, 401);                                         // other addresses are not affected
});

test('a unpaid-payment pile-up from one phone number cannot hold every seat', async () => {
  const env = await setup();
  const f = net();
  for (let i = 0; i < 3; i++) assert.equal((await checkout(env, f, { phone: '9876543210' })).http, 200);
  const fourth = await checkout(env, f, { phone: '9876543210' });
  assert.equal(fourth.http, 429);
  assert.equal(fourth.code, 'TOO_MANY_OPEN');
  assert.equal((await checkout(env, f, { phone: '9123456780' })).http, 200);                // someone else can still book
  assert.equal((await checkout(env, f, { phone: '9876543210' }, {}, NOW + 16 * 60)).http, 200);   // the old holds expired
});

test('paid orders do not count against the open-payment cap', async () => {
  const env = await setup();
  const f = net();
  for (let i = 0; i < 3; i++) {
    const o = await checkout(env, f, { phone: '9876543210' });
    const sig = await hmacHex(SECRETS.RAZORPAY_KEY_SECRET, `${o.order_id}|pay_${i}`);
    await eh.handleOrderVerify({ request: jsonRequest('https://x/v', { razorpay_order_id: o.order_id, razorpay_payment_id: `pay_${i}`, razorpay_signature: sig }), env, fetchFn: f, now: NOW });
  }
  assert.equal(await ev.openOrdersForPhone(env.DB, 'run-rave', '9876543210', NOW), 0);
  assert.equal((await checkout(env, f, { phone: '9876543210' })).http, 200);
});

/* ───────────── "did my payment go through?" (phones that lose the page) ───────────── */

const status = async (env, orderId, claim, now = NOW) => {
  const res = await eh.handleOrderStatus({ request: new Request(`https://x/s?order_id=${orderId}&claim=${claim}`), env, now });
  return { http: res.status, ...(await res.json()) };
};

test('order status: pending until paid, then the buyer can recover their tickets with the claim code', async () => {
  const env = await setup();
  const f = net();
  const o = await checkout(env, f, { items: [{ id: 't1', quantity: 2 }] });
  assert.match(o.claim, /^[a-z0-9]{32}$/);
  assert.deepEqual(await status(env, o.order_id, o.claim), { http: 200, status: 'pending' });

  const sig = await hmacHex(SECRETS.RAZORPAY_KEY_SECRET, `${o.order_id}|pay_1`);
  await handlers.handleWebhook({ request: await webhookRequest({ event: 'order.paid', created_at: NOW, payload: { order: { entity: { id: o.order_id } }, payment: { entity: { id: 'pay_1' } } } }), env, fetchFn: f, now: NOW });
  const paid = await status(env, o.order_id, o.claim);
  assert.equal(paid.status, 'paid');
  assert.equal(paid.tickets.length, 2);
  assert.match(paid.tickets[0].code, /^UB-[A-HJ-NP-Z2-9]{16}$/);
  void sig;
});

test('order status: wrong, missing or malformed claim codes learn nothing', async () => {
  const env = await setup();
  const f = net();
  const o = await checkout(env, f);
  await handlers.handleWebhook({ request: await webhookRequest({ event: 'order.paid', created_at: NOW, payload: { order: { entity: { id: o.order_id } }, payment: { entity: { id: 'pay_1' } } } }), env, fetchFn: f, now: NOW });
  for (const claim of ['', 'a'.repeat(32), 'short', 'A'.repeat(32), o.claim.slice(0, 31), `${o.claim}x`]) {
    const r = await status(env, o.order_id, claim);
    assert.equal(r.http, 404, claim);
    assert.equal(r.tickets, undefined);
  }
  assert.equal((await status(env, 'order_DOESNOTEXIST1', o.claim)).http, 404);
});

test('the claim code is never shown anywhere else (ticket page, attendee list, event list)', async () => {
  const env = await setup();
  const f = net();
  const o = await checkout(env, f);
  const sig = await hmacHex(SECRETS.RAZORPAY_KEY_SECRET, `${o.order_id}|pay_1`);
  const done = await (await eh.handleOrderVerify({ request: jsonRequest('https://x/v', { razorpay_order_id: o.order_id, razorpay_payment_id: 'pay_1', razorpay_signature: sig }), env, fetchFn: f, now: NOW })).json();
  const pages = [
    await (await eh.handleTicketGet({ request: new Request('https://x/t'), env, params: { code: done.tickets[0].code }, now: NOW })).text(),
    await (await eh.handleAdminAttendees({ request: new Request('https://x/a', { headers: TOKEN }), env, params: { slug: 'run-rave' } })).text(),
    await (await eh.handleEventsList({ env, now: NOW })).text(),
    JSON.stringify(done),
  ];
  for (const text of pages) assert.ok(!text.includes(o.claim));
});

test('order status is rate limited', async () => {
  const env = await setup();
  let blocked = 0;
  for (let i = 0; i < 302; i++) {
    const r = await eh.handleOrderStatus({ request: new Request(`https://x/s?order_id=order_X${i}abcdef&claim=${'a'.repeat(32)}`, { headers: ip('203.0.113.60') }), env, now: NOW });
    if (r.status === 429) blocked++;
  }
  assert.equal(blocked, 2);
});

/* ───────────────────────────── admin text safety ───────────────────────────── */

test('an announcement subject cannot carry line breaks or control characters', async () => {
  const env = await setup();
  const f = net();
  const o = await checkout(env, f);
  const sig = await hmacHex(SECRETS.RAZORPAY_KEY_SECRET, `${o.order_id}|pay_1`);
  await eh.handleOrderVerify({ request: jsonRequest('https://x/v', { razorpay_order_id: o.order_id, razorpay_payment_id: 'pay_1', razorpay_signature: sig }), env, fetchFn: f, now: NOW });
  const sent = [];
  const mail = async (url, init) => { if (url.includes('resend')) sent.push(JSON.parse(init.body)); return new Response('{"id":"x"}', { status: 200 }); };
  const res = await ah.handleAdminMessage({ request: jsonRequest('https://x/m', { subject: 'Hello\r\nBcc: attacker@example.com', message: 'Body\u0000 text' }, TOKEN), env, params: { slug: 'run-rave' }, fetchFn: mail, now: NOW });
  assert.equal(res.status, 200);
  assert.ok(!/[\r\n]/.test(sent[0].subject));
  assert.ok(!sent[0].text.includes('\u0000'));
});

/* ───────────────────────────── structure ───────────────────────────── */

test('unknown /api addresses have a JSON "not found" route (never a web page)', () => {
  const file = new URL('../functions/api/[[path]].js', import.meta.url);
  assert.ok(existsSync(file));
  assert.match(readFileSync(file, 'utf8'), /404/);
});

test('no file in the backend contains a Razorpay, Resend or other secret key', () => {
  const { readdirSync, statSync } = awaitlessFs();
  const bad = [];
  (function walk(dir) {
    for (const name of readdirSync(dir)) {
      const full = `${dir}/${name}`;
      if (statSync(full).isDirectory()) { if (name !== 'vendor') walk(full); continue; }
      if (!/\.(js|html|md|sql)$/.test(name)) continue;
      const text = readFileSync(full, 'utf8');
      if (/rzp_live_[A-Za-z0-9]{10,}|re_[A-Za-z0-9]{20,}|xkeysib-[A-Za-z0-9-]{20,}|github_pat_[A-Za-z0-9_]{20,}/.test(text)) bad.push(full);
    }
  })(new URL('../', import.meta.url).pathname.replace(/\/$/, ''));
  assert.deepEqual(bad, []);
});

import * as fsSync from 'node:fs';
function awaitlessFs() { return fsSync; }

/* ───────────── member free ticket follows the paid period ───────────── */

function addMember(env, { accessUntil, status = 'active', phone = '9876543210' }) {
  env.DB.raw.prepare("INSERT INTO members (id, name, phone, email, created_at, updated_at) VALUES (1, 'Asha Rao', ?, 'asha@example.com', ?, ?)").run(phone, NOW - DAY, NOW - DAY);
  env.DB.raw.prepare("INSERT INTO subscriptions (id, member_id, status, access_until, paid_count, last_event_at, created_at, updated_at) VALUES ('sub_TEST000001', 1, ?, ?, 1, ?, ?, ?)").run(status, accessUntil, NOW, NOW - DAY, NOW);
}

test('member ticket is free for a run inside the paid month, but not for one after it ends', async () => {
  const env = await setup();                               // run starts NOW + 7 days
  addMember(env, { accessUntil: NOW + 30 * DAY });
  const free = await checkout(env, net());
  assert.equal(free.http, 200);
  assert.equal(free.free, true);                            // covered: nothing to pay

  const env2 = await setup();
  addMember(env2, { accessUntil: NOW + 3 * DAY, status: 'cancelled' });   // period ends before the run, no renewal
  const paid = await checkout(env2, net());
  assert.equal(paid.http, 200);
  assert.ok(paid.amount > 0 && !paid.free);                 // must pay: membership does not reach that run
  assert.equal(paid.member, false);
});

test('a renewing member is covered for a run just after the billing date', async () => {
  const env = await setup();                               // run at NOW + 7 days
  addMember(env, { accessUntil: NOW + 7 * DAY - 3600, status: 'active' });  // renews 1 hour before the run
  const out = await checkout(env, net());
  assert.equal(out.free, true);
});
