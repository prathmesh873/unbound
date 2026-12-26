import test from 'node:test';
import assert from 'node:assert/strict';
import * as handlers from './api/membership.js';
import * as eh from './api/events.js';
import { hmacHex } from '../functions/_lib/razorpay/signatures.js';
import { makeEnv, jsonRequest, webhookRequest, NOW, DAY, SECRETS } from './helpers.js';

const START = NOW + 7 * DAY;
const TOKEN = { authorization: `Bearer ${SECRETS.ADMIN_TOKEN}` };
const PRICE = 29900; // ₹299 in paise

const rows = (env, sql, ...p) => env.DB.raw.prepare(sql).all(...p).map((r) => ({ ...r }));
const row = (env, sql, ...p) => ({ ...env.DB.raw.prepare(sql).get(...p) });

/** Stand-in for Razorpay's order API and Resend's email API. */
function fakeNet({ orderFails = false, emailFails = false } = {}) {
  const calls = { orders: [], emails: [] };
  let n = 0;
  const reply = (status, data) => new Response(JSON.stringify(data), { status });
  const fn = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.endsWith('/v1/orders')) {
      calls.orders.push(body);
      if (orderFails) return reply(400, { error: { description: 'The amount must be at least INR 1.00' } });
      n += 1;
      return reply(200, { id: `order_TEST${String(n).padStart(6, '0')}`, status: 'created' });
    }
    if (url === 'https://api.brevo.com/v3/smtp/email') {
      calls.brevo = calls.brevo || [];
      calls.brevo.push({ ...body, key: init.headers['api-key'] });
      return emailFails ? reply(401, { message: 'Sender is not validated' }) : reply(201, { messageId: '<m1>' });
    }
    if (url === 'https://api.resend.com/emails') {
      calls.emails.push({ ...body, auth: init.headers.Authorization });
      return emailFails ? reply(403, { message: 'The domain is not verified' }) : reply(200, { id: 'em_1' });
    }
    return reply(404, {});
  };
  fn.calls = calls;
  return fn;
}

const EVENT = {
  slug: 'run-rave', title: 'Run Rave', description: 'A sunrise 5K with music.', image_url: '/images/events/run-rave.jpg',
  location_name: 'PCMC, Pune', location_address: 'Sector 7, Pradhikaran, Nigdi, Pune 411044',
  map_url: 'https://maps.app.goo.gl/abc123', starts_at: START, price_rupees: 299, capacity: 5, max_per_order: 4, status: 'published',
};

const newEnv = (extra = {}) => makeEnv({ RESEND_API_KEY: 're_test_key', ...extra });

async function admin(env, method, path, body, { token = TOKEN, params = {}, fetchFn } = {}) {
  const request = new Request(`https://x${path}`, {
    method, headers: { 'content-type': 'application/json', ...token }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await (method === 'GET' ? eh.handleAdminEventsList : eh.handleAdminEventSave)({ request, env, params, now: NOW, fetchFn });
  return { http: res.status, ...(await res.json()) };
}
const createEvent = (env, over = {}) => admin(env, 'POST', '/api/admin/events', { ...EVENT, ...over });

async function checkout(env, net, slug, body, now = NOW) {
  const res = await eh.handleCheckout({
    request: jsonRequest(`https://x/api/events/${slug}/checkout`, body), env, params: { slug }, fetchFn: net, now,
  });
  return { http: res.status, ...(await res.json()) };
}
const buyer = (over = {}) => ({ name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210', quantity: 1, ...over });

async function verify(env, net, orderId, paymentId = 'pay_T1', { secret = SECRETS.RAZORPAY_KEY_SECRET, now = NOW } = {}) {
  const body = { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: await hmacHex(secret, `${orderId}|${paymentId}`) };
  const res = await eh.handleOrderVerify({ request: jsonRequest('https://x/api/orders/verify', body), env, fetchFn: net, now });
  return { http: res.status, ...(await res.json()) };
}

const orderPaidHook = (orderId, paymentId = 'pay_T1') => ({
  event: 'order.paid', created_at: NOW,
  payload: { order: { entity: { id: orderId } }, payment: { entity: { id: paymentId } } },
});
async function hook(env, net, event, opts) {
  const res = await handlers.handleWebhook({ request: await webhookRequest(event, opts), env, fetchFn: net, now: NOW });
  return { http: res.status, ...(await res.json()) };
}

/** An event on sale, plus a buyer who has started (not finished) checkout. */
async function setup({ event = {}, qty = 1, net = fakeNet(), env = newEnv() } = {}) {
  await createEvent(env, event);
  const out = await checkout(env, net, EVENT.slug, buyer({ quantity: qty }));
  return { env, net, out };
}

function addActiveMember(env, phone = '9876543210', accessUntil = NOW + 10 * DAY) {
  env.DB.raw.prepare("INSERT INTO members (phone, name, email, created_at, updated_at) VALUES (?, 'Member', 'm@example.com', ?, ?)").run(phone, NOW, NOW);
  env.DB.raw.prepare("INSERT INTO subscriptions (id, member_id, status, access_until, created_at, updated_at) VALUES ('sub_M1', 1, 'active', ?, ?, ?)").run(accessUntil, NOW, NOW);
}

/* ───────────────────────────────── admin: events ───────────────────────────────── */

test('admin: creating an event needs the admin token', async () => {
  const env = newEnv();
  assert.equal((await admin(env, 'POST', '/api/admin/events', EVENT, { token: {} })).http, 401);
  assert.equal((await admin(env, 'POST', '/api/admin/events', EVENT, { token: { authorization: 'Bearer nope-nope-nope-nope-1' } })).http, 401);
  assert.equal(rows(env, 'SELECT * FROM events').length, 0);
});

test('admin: create stores rupees as paise and reads an IST date', async () => {
  const env = newEnv();
  const out = await createEvent(env, { starts_at: '2026-12-13T05:30:00+05:30' });
  assert.equal(out.http, 201);
  assert.equal(out.event.price, PRICE);
  assert.equal(out.event.starts_at, Date.parse('2026-12-13T05:30:00+05:30') / 1000);
});

test('admin: bad input is rejected field by field and nothing is saved', async () => {
  const env = newEnv();
  const out = await createEvent(env, {
    slug: 'Bad Slug!', title: '', price_rupees: -5, image_url: 'javascript:alert(1)', map_url: 'http://insecure.example',
    starts_at: 'not a date', status: 'live', capacity: 2.5, max_per_order: 50,
  });
  assert.equal(out.http, 400);
  for (const f of ['slug', 'title', 'price_rupees', 'image_url', 'map_url', 'starts_at', 'status', 'capacity', 'max_per_order']) {
    assert.ok(out.fields[f], `expected an error for ${f}`);
  }
  assert.equal(rows(env, 'SELECT * FROM events').length, 0);
});

test('admin: duplicate address is refused', async () => {
  const env = newEnv();
  await createEvent(env);
  assert.equal((await createEvent(env, { title: 'Another' })).http, 409);
});

test('admin: editing changes only what was sent and never the address', async () => {
  const env = newEnv();
  await createEvent(env);
  const out = await admin(env, 'PUT', '/api/admin/events/run-rave', { slug: 'hijack', description: 'New text', image_url: '/images/events/new.jpg', location_address: 'New place' }, { params: { slug: 'run-rave' } });
  assert.equal(out.http, 200);
  assert.equal(out.event.slug, 'run-rave');
  assert.equal(out.event.description, 'New text');
  assert.equal(out.event.image_url, '/images/events/new.jpg');
  assert.equal(out.event.title, 'Run Rave');          // untouched
  assert.equal(out.event.price, PRICE);               // untouched
  assert.equal((await admin(env, 'PUT', '/x', { title: 'x' }, { params: { slug: 'ghost' } })).http, 404);
});

test('admin: list includes drafts and per-event stats', async () => {
  const { env, net, out } = await setup({ qty: 2 });
  await verify(env, net, out.order_id);
  await createEvent(env, { slug: 'draft-run', status: 'draft' });
  const list = await admin(env, 'GET', '/api/admin/events');
  const byslug = Object.fromEntries(list.events.map((e) => [e.slug, e]));
  assert.equal(list.events.length, 2);
  assert.equal(byslug['run-rave'].stats.tickets, 2);
  assert.equal(byslug['run-rave'].stats.revenue, 2 * PRICE);
  assert.equal(byslug['draft-run'].status, 'draft');
});

/* ───────────────────────────────── public pages ───────────────────────────────── */

test('public: lists published events only and hides the exact address and map', async () => {
  const env = newEnv();
  await createEvent(env);
  await createEvent(env, { slug: 'secret-draft', status: 'draft' });
  const res = await eh.handleEventsList({ env, now: NOW });
  const data = await res.json();
  assert.deepEqual(data.events.map((e) => e.slug), ['run-rave']);
  const text = JSON.stringify(data);
  assert.ok(!text.includes('Pradhikaran'));
  assert.ok(!text.includes('maps.app.goo.gl'));
  assert.equal(data.events[0].location_name, 'PCMC, Pune');
  assert.equal(data.events[0].remaining, 5);
  assert.equal(data.events[0].on_sale, true);
});

test('public: a draft is a 404; a closed run is visible but not on sale; old runs drop off the list', async () => {
  const env = newEnv();
  await createEvent(env, { slug: 'draft-run', status: 'draft' });
  await createEvent(env, { slug: 'closed-run', status: 'closed' });
  await createEvent(env, { slug: 'old-run', starts_at: NOW - DAY });
  assert.equal((await eh.handleEventGet({ env, params: { slug: 'draft-run' }, now: NOW })).status, 404);
  const closed = await (await eh.handleEventGet({ env, params: { slug: 'closed-run' }, now: NOW })).json();
  assert.equal(closed.event.on_sale, false);
  const list = await (await eh.handleEventsList({ env, now: NOW })).json();
  assert.ok(!list.events.some((e) => e.slug === 'old-run'));
});

/* ───────────────────────────────────── checkout ───────────────────────────────────── */

test('checkout: creates a Razorpay order for price x quantity and holds the seats', async () => {
  const { env, net, out } = await setup({ qty: 2 });
  assert.equal(out.http, 200);
  assert.equal(net.calls.orders[0].amount, 2 * PRICE);
  assert.equal(net.calls.orders[0].currency, 'INR');
  assert.equal(out.amount, 2 * PRICE);
  assert.equal(out.key_id, SECRETS.RAZORPAY_KEY_ID);
  assert.deepEqual(out.prefill, { name: 'Asha Rao', email: 'asha@example.com', contact: '+919876543210' });
  const o = row(env, 'SELECT * FROM orders');
  assert.equal(o.status, 'created');
  assert.equal(o.quantity, 2);
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 0); // nothing issued before payment
});

test('checkout: a share link tags whoever books through it, and cannot write junk or claim influencer', async () => {
  const env = newEnv(); const net = fakeNet();
  await createEvent(env, { capacity: 0 });                                                     // 0 = no seat limit
  const tagOf = (phone) => row(env, 'SELECT tag FROM orders WHERE buyer_phone = ?', phone).tag;

  await checkout(env, net, EVENT.slug, buyer());                                              // plain link: unchanged
  assert.equal(tagOf('9876543210'), 'general');

  await checkout(env, net, EVENT.slug, buyer({ phone: '9876543211', ref: 'College Fest!' }));  // tidied into a slug
  assert.equal(tagOf('9876543211'), 'college-fest');

  await checkout(env, net, EVENT.slug, buyer({ phone: '9876543212', ref: 'influencer' }));     // reserved admin label
  assert.equal(tagOf('9876543212'), 'general');

  await checkout(env, net, EVENT.slug, buyer({ phone: '9876543213', ref: '<script>x</script>' }));
  assert.equal(tagOf('9876543213'), 'scriptxscript');                                          // stripped to safe characters

  await checkout(env, net, EVENT.slug, buyer({ phone: '9876543214', ref: 'x'.repeat(80) }));
  assert.equal(tagOf('9876543214').length, 24);                                                // capped

  await checkout(env, net, EVENT.slug, buyer({ phone: '9876543215', ref: '---' }));
  assert.equal(tagOf('9876543215'), 'general');                                                // nothing usable left
});

test('checkout: rejects bad details, bad quantities, draft, closed and started runs without calling Razorpay', async () => {
  const env = newEnv(); const net = fakeNet();
  await createEvent(env);
  await createEvent(env, { slug: 'draft-run', status: 'draft' });
  await createEvent(env, { slug: 'closed-run', status: 'closed' });
  await createEvent(env, { slug: 'started-run', starts_at: NOW - 60 });

  assert.equal((await checkout(env, net, 'run-rave', buyer({ name: 'A', email: 'bad', phone: '1' }))).http, 400);
  for (const quantity of [0, 5, 1.5, -1, 'two']) {
    assert.equal((await checkout(env, net, 'run-rave', buyer({ quantity }))).http, 400, String(quantity));
  }
  assert.equal((await checkout(env, net, 'draft-run', buyer())).http, 404);
  assert.equal((await checkout(env, net, 'nope', buyer())).http, 404);
  assert.equal((await checkout(env, net, 'closed-run', buyer())).http, 409);
  assert.equal((await checkout(env, net, 'started-run', buyer())).http, 409);
  assert.equal(net.calls.orders.length, 0);
  assert.equal(rows(env, 'SELECT * FROM orders').length, 0);
});

test('checkout: capacity counts paid and recent unpaid orders; stale holds expire', async () => {
  const env = newEnv(); const net = fakeNet();
  await createEvent(env, { capacity: 5 });
  assert.equal((await checkout(env, net, 'run-rave', buyer({ quantity: 4 }))).http, 200);

  const tooMany = await checkout(env, net, 'run-rave', buyer({ quantity: 2, phone: '9123456780', email: 'b@example.com' }));
  assert.equal(tooMany.http, 409);
  assert.equal(tooMany.code, 'SOLD_OUT');
  assert.equal(tooMany.remaining, 1);

  // The unpaid hold lapses after 15 minutes, freeing the seats.
  const later = await checkout(env, net, 'run-rave', buyer({ quantity: 2, phone: '9123456780', email: 'b@example.com' }), NOW + 16 * 60);
  assert.equal(later.http, 200);
});

test('checkout: a paid order keeps its seats forever', async () => {
  const { env, net, out } = await setup({ event: { capacity: 2 }, qty: 2 });
  await verify(env, net, out.order_id);
  const next = await checkout(env, net, 'run-rave', buyer({ phone: '9123456780', email: 'b@example.com' }), NOW + DAY);
  assert.equal(next.http, 409);
  assert.equal(next.code, 'SOLD_OUT');
});

test('checkout: Razorpay refusing the order returns a generic error (no internal reason) and stores nothing', async () => {
  const env = newEnv();
  await createEvent(env);
  const out = await checkout(env, fakeNet({ orderFails: true }), 'run-rave', buyer());
  assert.equal(out.http, 500);
  assert.equal(out.detail, undefined);
  assert.ok(!JSON.stringify(out).includes('amount must be'));
  assert.equal(rows(env, 'SELECT * FROM orders').length, 0);
});

test('checkout: answers 503 when payments are not configured', async () => {
  const env = newEnv({ RAZORPAY_KEY_SECRET: undefined });
  await createEvent(env);
  assert.equal((await checkout(env, fakeNet(), 'run-rave', buyer())).http, 503);
});

/* ───────────────────────────── members and free runs ───────────────────────────── */

test('member: an active member gets their own ticket free, with no payment and an email', async () => {
  const env = newEnv(); const net = fakeNet();
  await createEvent(env);
  addActiveMember(env);
  const out = await checkout(env, net, 'run-rave', buyer());
  assert.equal(out.http, 200);
  assert.equal(out.free, true);
  assert.equal(out.member, true);
  assert.equal(out.tickets.length, 1);
  assert.equal(net.calls.orders.length, 0);          // Razorpay never involved
  assert.equal(net.calls.emails.length, 1);
  assert.equal(row(env, 'SELECT status, amount, member_free FROM orders').amount, 0);
});

test('member: bringing friends, only the extra tickets are charged', async () => {
  const { env, net, out } = await setup({ qty: 3, env: (() => { const e = newEnv(); addActiveMember(e); return e; })() });
  assert.equal(out.free, undefined);
  assert.equal(out.amount, 2 * PRICE);               // 3 tickets, one covered by the membership
  assert.equal(net.calls.orders[0].amount, 2 * PRICE);
  await verify(env, net, out.order_id);
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 3);
});

test('member: the free ticket is once per run; a second booking pays full price', async () => {
  const env = newEnv(); const net = fakeNet();
  await createEvent(env);
  addActiveMember(env);
  await checkout(env, net, 'run-rave', buyer());
  const second = await checkout(env, net, 'run-rave', buyer());
  assert.equal(second.amount, PRICE);
  assert.equal(second.member, false);
});

test('member: a lapsed membership gets no free ticket', async () => {
  const env = newEnv(); const net = fakeNet();
  await createEvent(env);
  addActiveMember(env, '9876543210', NOW - DAY);
  const out = await checkout(env, net, 'run-rave', buyer());
  assert.equal(out.amount, PRICE);
  assert.equal(out.member, false);
});

test('free run (price 0): tickets and email are issued immediately', async () => {
  const env = newEnv(); const net = fakeNet();
  await createEvent(env, { price_rupees: 0 });
  const out = await checkout(env, net, 'run-rave', buyer({ quantity: 2 }));
  assert.equal(out.free, true);
  assert.equal(out.tickets.length, 2);
  assert.equal(net.calls.orders.length, 0);
});

/* ───────────────────────────────── payment → tickets ───────────────────────────────── */

test('verify: a good payment issues one unique ticket per person and emails the details', async () => {
  const { env, net, out } = await setup({ qty: 3 });
  const done = await verify(env, net, out.order_id, 'pay_REAL1');
  assert.equal(done.http, 200);
  assert.equal(done.tickets.length, 3);
  const codes = done.tickets.map((t) => t.code);
  assert.equal(new Set(codes).size, 3);
  for (const c of codes) assert.match(c, /^UB-[A-HJ-NP-Z2-9]{16}$/);

  const o = row(env, 'SELECT * FROM orders');
  assert.equal(o.status, 'paid');
  assert.equal(o.payment_id, 'pay_REAL1');
  assert.equal(o.email_status, 'sent');

  assert.equal(net.calls.emails.length, 1);
  const mail = net.calls.emails[0];
  assert.deepEqual(mail.to, ['asha@example.com']);
  assert.equal(mail.auth, 'Bearer re_test_key');
  assert.match(mail.subject, /Run Rave/);
  assert.ok(mail.html.includes('Sector 7, Pradhikaran, Nigdi'));          // location is in the email
  assert.ok(mail.html.includes('https://maps.app.goo.gl/abc123'));
  for (const c of codes) {
    assert.ok(mail.html.includes(`/api/tickets/${c}/qr"`), 'QR image for ' + c);
    assert.ok(mail.text.includes(c));
  }
});

test('verify: pressing the button twice never creates extra tickets or a second email', async () => {
  const { env, net, out } = await setup({ qty: 2 });
  const a = await verify(env, net, out.order_id);
  const b = await verify(env, net, out.order_id);
  assert.deepEqual(a.tickets, b.tickets);
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 2);
  assert.equal(net.calls.emails.length, 1);
});

test('verify: forged, wrong-secret, swapped and unknown payments issue nothing', async () => {
  const { env, net, out } = await setup();
  const good = await hmacHex(SECRETS.RAZORPAY_KEY_SECRET, `${out.order_id}|pay_T1`);
  const attempts = [
    { razorpay_order_id: out.order_id, razorpay_payment_id: 'pay_T1', razorpay_signature: 'deadbeef' },
    { razorpay_order_id: out.order_id, razorpay_payment_id: 'pay_OTHER', razorpay_signature: good },
    { razorpay_order_id: 'order_OTHER', razorpay_payment_id: 'pay_T1', razorpay_signature: good },
    { razorpay_order_id: out.order_id },
  ];
  for (const body of attempts) {
    const res = await eh.handleOrderVerify({ request: jsonRequest('https://x/v', body), env, fetchFn: net, now: NOW });
    assert.equal(res.status, 400);
  }
  assert.equal((await verify(env, net, out.order_id, 'pay_T1', { secret: 'attacker' })).http, 400);
  assert.equal((await verify(env, net, 'order_NEVERISSUED')).http, 404);
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 0);
  assert.equal(net.calls.emails.length, 0);
  assert.equal(row(env, 'SELECT status FROM orders').status, 'created');
});

test('webhook order.paid issues tickets even if the buyer closed the browser', async () => {
  const { env, net, out } = await setup({ qty: 2 });
  const r = await hook(env, net, orderPaidHook(out.order_id), { eventId: 'evt_op1' });
  assert.equal(r.http, 200);
  assert.equal(r.result, 'order_fulfilled');
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 2);
  assert.equal(net.calls.emails.length, 1);

  const again = await hook(env, net, orderPaidHook(out.order_id), { eventId: 'evt_op1' });
  assert.equal(again.duplicate, true);
  const late = await verify(env, net, out.order_id);                 // browser finally returns
  assert.equal(late.tickets.length, 2);
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 2);
  assert.equal(net.calls.emails.length, 1);
});

test('browser and webhook arriving at the same instant still give exactly one set of tickets and one email', async () => {
  const { env, net, out } = await setup({ qty: 3 });
  await Promise.all([
    verify(env, net, out.order_id),
    hook(env, net, orderPaidHook(out.order_id), { eventId: 'evt_race' }),
    verify(env, net, out.order_id),
  ]);
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 3);
  assert.equal(net.calls.emails.length, 1);
  assert.equal(row(env, 'SELECT status FROM orders').status, 'paid');
});

test('webhook: order.paid for an order we never created is acknowledged and ignored', async () => {
  const { env, net } = await setup();
  const r = await hook(env, net, orderPaidHook('order_STRANGER'));
  assert.equal(r.http, 200);
  assert.equal(r.result, 'unknown_order');
});

test('webhook: order.paid with a bad signature is rejected', async () => {
  const { env, net, out } = await setup();
  const r = await hook(env, net, orderPaidHook(out.order_id), { secret: 'attacker' });
  assert.equal(r.http, 401);
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 0);
});

/* ───────────────────────────────────── email trouble ───────────────────────────────────── */

test('email down: the payment still succeeds, tickets exist, and the failure is recorded for resending', async () => {
  const env = newEnv();
  const bad = fakeNet({ emailFails: true });
  await createEvent(env);
  const out = await checkout(env, bad, 'run-rave', buyer());
  const done = await verify(env, bad, out.order_id);
  assert.equal(done.http, 200);
  assert.equal(done.tickets.length, 1);
  assert.equal(done.email, 'failed');
  const o = row(env, 'SELECT email_status, email_error FROM orders');
  assert.equal(o.email_status, 'failed');
  assert.match(o.email_error, /not verified/);

  // Admin fixes the domain, then resends.
  const good = fakeNet();
  const res = await eh.handleAdminResend({
    request: new Request('https://x/resend', { method: 'POST', headers: TOKEN }), env, params: { id: out.order_id }, fetchFn: good, now: NOW,
  });
  assert.equal((await res.json()).ok, true);
  assert.equal(good.calls.emails.length, 1);
  assert.equal(row(env, 'SELECT email_status FROM orders').email_status, 'sent');
});

test('no email key set: tickets are still issued and the order is flagged as skipped', async () => {
  const env = makeEnv(); // no RESEND_API_KEY
  const net = fakeNet();
  await createEvent(env);
  const out = await checkout(env, net, 'run-rave', buyer());
  const done = await verify(env, net, out.order_id);
  assert.equal(done.tickets.length, 1);
  assert.equal(done.email, 'skipped');
  assert.equal(net.calls.emails.length, 0);
});

test('email: hostile names are escaped so they cannot inject markup', async () => {
  const env = newEnv(); const net = fakeNet();
  await createEvent(env, { title: 'Run <script>alert(1)</script>' });
  const out = await checkout(env, net, 'run-rave', buyer({ name: '<img src=x onerror=alert(1)> Asha' }));
  await verify(env, net, out.order_id);
  const html = net.calls.emails[0].html;
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('resend: needs the admin token and a paid order', async () => {
  const { env, net, out } = await setup();
  const call = (headers, id) => eh.handleAdminResend({ request: new Request('https://x/r', { method: 'POST', headers }), env, params: { id }, fetchFn: net, now: NOW });
  assert.equal((await call({}, out.order_id)).status, 401);
  assert.equal((await call(TOKEN, out.order_id)).status, 404);   // not paid yet
  assert.equal((await call(TOKEN, 'order_NOPE')).status, 404);
});

/* ─────────────────────────────────── ticket page and QR ─────────────────────────────────── */

async function paidTicket(qty = 1) {
  const s = await setup({ qty });
  const done = await verify(s.env, s.net, s.out.order_id);
  return { ...s, codes: done.tickets.map((t) => t.code) };
}

test('ticket page: shows the exact address to the holder of the code, and 404s otherwise', async () => {
  const { env, codes } = await paidTicket();
  const res = await eh.handleTicketGet({ env, params: { code: codes[0].toLowerCase() } });
  const t = await res.json();
  assert.equal(res.status, 200);
  assert.equal(t.status, 'valid');
  assert.equal(t.event.location_address, 'Sector 7, Pradhikaran, Nigdi, Pune 411044');
  assert.equal((await eh.handleTicketGet({ env, params: { code: 'UB-AAAAAAAAAAAAAAAA' } })).status, 404);
  assert.equal((await eh.handleTicketGet({ env, params: { code: "x' OR 1=1" } })).status, 404);
});

test('QR image: a real PNG for a real ticket, 404 for anything else', async () => {
  const { env, codes } = await paidTicket();
  const res = await eh.handleTicketQr({ env, params: { code: `${codes[0]}.png` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(bytes.length > 300);
  assert.equal((await eh.handleTicketQr({ env, params: { code: 'UB-AAAAAAAAAAAAAAAA.png' } })).status, 404);
});

/* ───────────────────────────────────── door scanner ───────────────────────────────────── */

const scan = async (env, body, headers = TOKEN, now = NOW) => {
  const res = await eh.handleAdminScan({ request: jsonRequest('https://x/api/admin/scan', body, headers), env, now });
  return { http: res.status, ...(await res.json()) };
};

test('scan: needs the admin token', async () => {
  const { env, codes } = await paidTicket();
  assert.equal((await scan(env, { code: codes[0] }, {})).http, 401);
  assert.equal(row(env, 'SELECT status FROM tickets').status, 'valid');
});

test('scan: first scan lets them in, second says already used', async () => {
  const { env, codes } = await paidTicket(2);
  const first = await scan(env, { code: codes[0] });
  assert.equal(first.result, 'ok');
  assert.equal(first.holder_name, 'Asha Rao');
  assert.equal(first.event_title, 'Run Rave');
  assert.equal(first.seq, 1);
  assert.equal(first.quantity, 2);

  const again = await scan(env, { code: codes[0] }, TOKEN, NOW + 600);
  assert.equal(again.result, 'already_used');
  assert.equal(again.checked_in_at, NOW);                 // when they first came in
  assert.equal((await scan(env, { code: codes[1] })).result, 'ok'); // the other ticket in the same order is separate
});

test('scan: unknown, garbage and malformed codes are invalid and change nothing', async () => {
  const { env, codes } = await paidTicket();
  for (const code of ['UB-AAAAAAAAAAAAAAAA', 'hello', '', null, 12345, "UB-'; DROP TABLE tickets;--"]) {
    assert.equal((await scan(env, { code })).result, 'invalid', String(code));
  }
  assert.equal(row(env, 'SELECT status FROM tickets').status, 'valid');
  assert.equal((await scan(env, 'not json')).http, 400);
});

test('scan: tolerates lowercase, spaces, and a QR that holds a full ticket link', async () => {
  const { env, codes } = await paidTicket(2);
  assert.equal((await scan(env, { code: `  ${codes[0].toLowerCase()} ` })).result, 'ok');
  assert.equal((await scan(env, { code: `https://unboundrunclub.in/ticket.html?c=${codes[1]}` })).result, 'ok');
});

test('scan: a ticket for another run is refused when the scanner is set to this run', async () => {
  const { env, codes } = await paidTicket();
  const wrong = await scan(env, { code: codes[0], event_slug: 'some-other-run' });
  assert.equal(wrong.result, 'wrong_event');
  assert.equal(row(env, 'SELECT status FROM tickets').status, 'valid'); // not consumed by the mistake
  assert.equal((await scan(env, { code: codes[0], event_slug: 'run-rave' })).result, 'ok');
});

test('scan: a voided ticket is refused', async () => {
  const { env, codes } = await paidTicket();
  env.DB.raw.prepare("UPDATE tickets SET status = 'void'").run();
  assert.equal((await scan(env, { code: codes[0] })).result, 'void');
});

test('scan: member tickets are flagged so you can see who is a member at the door', async () => {
  const env = newEnv(); const net = fakeNet();
  await createEvent(env);
  addActiveMember(env);
  const out = await checkout(env, net, 'run-rave', buyer());
  const s = await scan(env, { code: out.tickets[0].code });
  assert.equal(s.result, 'ok');
  assert.equal(s.member, true);
});

test('scan: two phones scanning the same ticket at once let exactly one person in', async () => {
  const { env, codes } = await paidTicket();
  const results = await Promise.all([scan(env, { code: codes[0] }), scan(env, { code: codes[0] }), scan(env, { code: codes[0] })]);
  const outcomes = results.map((r) => r.result).sort();
  assert.deepEqual(outcomes, ['already_used', 'already_used', 'ok']);
});

/* ───────────────────────────────────── attendee list ───────────────────────────────────── */

const attendees = (env, slug, query = '', headers = TOKEN) =>
  eh.handleAdminAttendees({ request: new Request(`https://x/api/admin/events/${slug}/attendees${query}`, { headers }), env, params: { slug } });

test('attendees: needs the token, lists everyone, and gives stats', async () => {
  const { env, codes } = await paidTicket(2);
  await scan(env, { code: codes[0] });
  assert.equal((await attendees(env, 'run-rave', '', {})).status, 401);
  assert.equal((await attendees(env, 'ghost')).status, 404);
  const data = await (await attendees(env, 'run-rave')).json();
  assert.equal(data.attendees.length, 2);
  assert.deepEqual(data.stats, { tickets: 2, checked_in: 1, revenue: 2 * PRICE });
  assert.equal(data.attendees[0].buyer_phone, '9876543210');
});

test('attendees CSV: formulas in names are neutralised', async () => {
  const env = newEnv(); const net = fakeNet();
  await createEvent(env);
  const out = await checkout(env, net, 'run-rave', buyer({ name: '=HYPERLINK("http://evil","x")' }));
  await verify(env, net, out.order_id);
  const res = await attendees(env, 'run-rave', '?format=csv');
  assert.match(res.headers.get('content-type'), /text\/csv/);
  const csv = await res.text();
  assert.ok(csv.startsWith('code,holder_name,type_name,status'));
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil"",""x"")"`), csv);
});

/* ───────────────────────────── free email providers ───────────────────────────── */

test('email via Brevo (free, works with a Gmail sender): sent with the ticket details', async () => {
  const env = makeEnv({ BREVO_API_KEY: 'xkeysib-test', EMAIL_FROM: 'UNBOUND Run Club <myclub@gmail.com>' });
  const net = fakeNet();
  await createEvent(env);
  const out = await checkout(env, net, 'run-rave', buyer());
  const done = await verify(env, net, out.order_id);
  assert.equal(done.email, 'sent');
  assert.equal(net.calls.emails.length, 0);          // not Resend
  const mail = net.calls.brevo[0];
  assert.equal(mail.key, 'xkeysib-test');
  assert.deepEqual(mail.sender, { name: 'UNBOUND Run Club', email: 'myclub@gmail.com' });
  assert.deepEqual(mail.to, [{ email: 'asha@example.com', name: 'Asha Rao' }]);
  assert.ok(mail.htmlContent.includes('Sector 7, Pradhikaran, Nigdi'));
  assert.ok(mail.htmlContent.includes(`/api/tickets/${done.tickets[0].code}/qr"`));
});

test('email via Brevo: a rejected sender is recorded as failed, the payment still stands', async () => {
  const env = makeEnv({ BREVO_API_KEY: 'xkeysib-test', EMAIL_FROM: 'someone@gmail.com' });
  const net = fakeNet({ emailFails: true });
  await createEvent(env);
  const out = await checkout(env, net, 'run-rave', buyer());
  const done = await verify(env, net, out.order_id);
  assert.equal(done.http, 200);
  assert.equal(done.tickets.length, 1);
  assert.equal(done.email, 'failed');
  assert.match(row(env, 'SELECT email_error FROM orders').email_error, /not validated/);
});

/* ───────────────────────────── ticket types: Standard 300 / Basic 200 ───────────────────────────── */

const TYPES = [{ name: 'Standard', price_rupees: 300 }, { name: 'Basic', price_rupees: 200 }];
const typedEvent = (env, over = {}) => createEvent(env, { ticket_types: TYPES, ...over });

async function typedCheckout(env, net, items, over = {}) {
  return checkout(env, net, 'run-rave', { ...buyer(), quantity: undefined, items, ...over });
}

test('types: an event can sell two ticket types; the lowest price is the "from" price', async () => {
  const env = newEnv();
  const out = await typedEvent(env);
  assert.equal(out.http, 201);
  assert.deepEqual(out.event.ticket_types.map((t) => [t.id, t.name, t.price]), [['t1', 'Standard', 30000], ['t2', 'Basic', 20000]]);
  assert.equal(out.event.price, 20000);

  const pub = await (await eh.handleEventGet({ env, params: { slug: 'run-rave' }, now: NOW })).json();
  assert.deepEqual(pub.event.ticket_types.map((t) => t.price_rupees), [300, 200]);
  assert.equal(pub.event.price_rupees, 200);
});

test('types: bad ticket-type lists are refused', async () => {
  const env = newEnv();
  const bads = [[], 'nope', Array(5).fill({ name: 'X', price_rupees: 100 }), [{ name: '', price_rupees: 100 }],
    [{ name: 'A', price_rupees: -1 }], [{ name: 'A', price_rupees: 'free' }], [{ name: 'A', price_rupees: '' }], [{ name: 'A', price_rupees: null }], [{ name: 'A' }], [{ name: 'x'.repeat(41), price_rupees: 1 }]];
  for (const ticket_types of bads) {
    const out = await createEvent(env, { ticket_types });
    assert.equal(out.http, 400, JSON.stringify(ticket_types).slice(0, 50));
    assert.ok(out.fields.ticket_types);
  }
  assert.equal(rows(env, 'SELECT * FROM events').length, 0);
});

test('types: editing swaps the types; sending only a single price goes back to one ticket type', async () => {
  const env = newEnv();
  await typedEvent(env);
  const edited = await admin(env, 'PUT', '/x', { ticket_types: [{ name: 'Early', price_rupees: 150 }] }, { params: { slug: 'run-rave' } });
  assert.deepEqual(edited.event.ticket_types.map((t) => t.name), ['Early']);
  assert.equal(edited.event.price, 15000);
  const single = await admin(env, 'PUT', '/x', { price_rupees: 250 }, { params: { slug: 'run-rave' } });
  assert.deepEqual(single.event.ticket_types.map((t) => [t.name, t.price]), [['General', 25000]]);
});

test('types: a mixed basket is priced per type and ticketed with the right type names', async () => {
  const env = newEnv(); const net = fakeNet();
  await typedEvent(env);
  const out = await typedCheckout(env, net, [{ id: 't1', quantity: 1 }, { id: 't2', quantity: 2 }]);
  assert.equal(out.http, 200);
  assert.equal(out.amount, 30000 + 2 * 20000);                  // 1 x 300 + 2 x 200 = 700
  assert.equal(net.calls.orders[0].amount, 70000);
  const items = JSON.parse(row(env, 'SELECT items FROM orders').items);
  assert.deepEqual(items.map((i) => [i.name, i.qty, i.price]), [['Basic', 2, 20000], ['Standard', 1, 30000]]); // cheapest first

  const done = await verify(env, net, out.order_id);
  assert.deepEqual(rows(env, 'SELECT seq, type_name FROM tickets ORDER BY seq').map((t) => t.type_name), ['Basic', 'Basic', 'Standard']);
  const mail = net.calls.emails[0];
  assert.ok(mail.html.includes('Basic'));
  assert.ok(mail.html.includes('Standard'));
  assert.equal(done.tickets.length, 3);
});

test('types: only the chosen types count; unknown types, negative and empty baskets are refused', async () => {
  const env = newEnv(); const net = fakeNet();
  await typedEvent(env);
  assert.equal((await typedCheckout(env, net, [{ id: 't9', quantity: 1 }])).http, 400);          // type does not exist
  assert.equal((await typedCheckout(env, net, [{ id: 't1', quantity: -1 }])).http, 400);
  assert.equal((await typedCheckout(env, net, [{ id: 't1', quantity: 1.5 }])).http, 400);
  assert.equal((await typedCheckout(env, net, [{ id: 't1', quantity: 0 }, { id: 't2', quantity: 0 }])).http, 400); // nothing chosen
  assert.equal((await typedCheckout(env, net, [{ id: 't1', quantity: 3 }, { id: 't2', quantity: 2 }])).http, 400);  // 5 > max 4
  assert.equal((await typedCheckout(env, net, 'oops')).http, 200);                                // not a list: falls back to 1 ticket
  assert.equal(net.calls.orders.length, 1);
});

test('types: the same type listed twice is added together, not double counted wrongly', async () => {
  const env = newEnv(); const net = fakeNet();
  await typedEvent(env);
  const out = await typedCheckout(env, net, [{ id: 't2', quantity: 1 }, { id: 't2', quantity: 1 }]);
  assert.equal(out.amount, 40000);
});

test('types + member: the member\'s free ticket is the cheapest one they chose', async () => {
  const env = newEnv(); const net = fakeNet();
  await typedEvent(env);
  addActiveMember(env);
  const out = await typedCheckout(env, net, [{ id: 't1', quantity: 1 }, { id: 't2', quantity: 1 }]);
  assert.equal(out.amount, 30000);                                // 300 + 200, minus the free 200 ticket
  assert.equal(out.member, true);
  const done = await verify(env, net, out.order_id);
  const first = rows(env, 'SELECT type_name FROM tickets WHERE seq = 1')[0];
  assert.equal(first.type_name, 'Basic');                          // seq 1 = the free, cheapest ticket
  const s = await scan(env, { code: done.tickets[0].code });
  assert.equal(s.member, true);
  assert.equal(s.ticket_type, 'Basic');
  assert.equal((await scan(env, { code: done.tickets[1].code })).member, false);
});

test('types + member: a member buying one Standard ticket gets it entirely free', async () => {
  const env = newEnv(); const net = fakeNet();
  await typedEvent(env);
  addActiveMember(env);
  const out = await typedCheckout(env, net, [{ id: 't1', quantity: 1 }]);
  assert.equal(out.free, true);
  assert.equal(rows(env, 'SELECT type_name FROM tickets')[0].type_name, 'Standard');
  assert.equal(net.calls.orders.length, 0);
});

test('types: the scanner and ticket page tell you which type of ticket it is', async () => {
  const env = newEnv(); const net = fakeNet();
  await typedEvent(env);
  const out = await typedCheckout(env, net, [{ id: 't1', quantity: 1 }]);
  const done = await verify(env, net, out.order_id);
  const page = await (await eh.handleTicketGet({ env, params: { code: done.tickets[0].code } })).json();
  assert.equal(page.ticket_type, 'Standard');
  assert.equal(page.checked_in_at, null);                          // not yet checked in
  assert.equal((await scan(env, { code: done.tickets[0].code })).ticket_type, 'Standard');
  const csv = await (await attendees(env, 'run-rave', '?format=csv')).text();
  assert.ok(csv.includes('"Standard"'));
});

/* ───────────────────────────── link-only (unlisted) runs ───────────────────────────── */

test('unlisted: hidden from the public list, but its link works and tickets can be bought', async () => {
  const env = newEnv(); const net = fakeNet();
  await typedEvent(env, { status: 'unlisted' });
  const list = await (await eh.handleEventsList({ env, now: NOW })).json();
  assert.equal(list.events.length, 0);
  const one = await (await eh.handleEventGet({ env, params: { slug: 'run-rave' }, now: NOW })).json();
  assert.equal(one.event.on_sale, true);
  assert.equal((await typedCheckout(env, net, [{ id: 't1', quantity: 1 }])).http, 200);
});

test('unlisted: a draft is still fully hidden and unbuyable', async () => {
  const env = newEnv(); const net = fakeNet();
  await typedEvent(env, { status: 'draft' });
  assert.equal((await eh.handleEventGet({ env, params: { slug: 'run-rave' }, now: NOW })).status, 404);
  assert.equal((await typedCheckout(env, net, [{ id: 't1', quantity: 1 }])).http, 404);
});

/* ───────────────────────────────────── coffee scanner ───────────────────────────────────── */

const coffee = async (env, body, headers = TOKEN, now = NOW) => {
  const res = await eh.handleAdminCoffee({ request: jsonRequest('https://x/api/admin/coffee', body, headers), env, now });
  return { http: res.status, ...(await res.json()) };
};
const setStock = (env, n) =>
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('coffee_stock', ?)").run(String(n));

test('coffee: needs the admin token, and an anonymous scan hands out nothing', async () => {
  const { env, codes } = await paidTicket();
  assert.equal((await coffee(env, { code: codes[0] }, {})).http, 401);
  assert.equal(row(env, 'SELECT coffee_at FROM tickets').coffee_at, null);
});

test('coffee: first scan hands it over, a second scan of the same QR is refused', async () => {
  const { env, codes } = await paidTicket();

  const first = await coffee(env, { code: codes[0] });
  assert.equal(first.result, 'ok');
  assert.equal(first.taken, 1);
  assert.equal(row(env, 'SELECT coffee_at FROM tickets').coffee_at, NOW);

  // The scammer comes back with the same QR, later in the morning.
  const again = await coffee(env, { code: codes[0] }, TOKEN, NOW + 900);
  assert.equal(again.result, 'already_taken');
  assert.equal(again.coffee_at, NOW, 'reports when it actually went, not the repeat scan');
  assert.equal(again.taken, 1, 'the count does not move');
  assert.equal(row(env, 'SELECT coffee_at FROM tickets').coffee_at, NOW, 'and the ticket keeps its first time');
});

test('coffee: the entry scan and the coffee scan do not spend each other', async () => {
  const { env, codes } = await paidTicket();

  assert.equal((await scan(env, { code: codes[0] })).result, 'ok');
  const t1 = row(env, 'SELECT status, checked_in_at, coffee_at FROM tickets');
  assert.equal(t1.status, 'used');
  assert.equal(t1.coffee_at, null, 'checking in leaves the coffee untouched');

  assert.equal((await coffee(env, { code: codes[0] }, TOKEN, NOW + 60)).result, 'ok');
  const t2 = row(env, 'SELECT status, checked_in_at, coffee_at FROM tickets');
  assert.equal(t2.checked_in_at, NOW, 'and taking the coffee leaves the check-in alone');
  assert.equal(t2.coffee_at, NOW + 60);
});

test('coffee: a ticket can take its coffee without being checked in first', async () => {
  const { env, codes } = await paidTicket();
  assert.equal((await coffee(env, { code: codes[0] })).result, 'ok');
  assert.equal(row(env, 'SELECT status FROM tickets').status, 'valid');
});

test('coffee: every ticket of one order gets its own coffee', async () => {
  const { env, codes } = await paidTicket(3);
  for (const c of codes) assert.equal((await coffee(env, { code: c })).result, 'ok');
  assert.equal(rows(env, 'SELECT coffee_at FROM tickets WHERE coffee_at IS NOT NULL').length, 3);
});

test('coffee: the stock caps the run, and the cap cannot be walked past', async () => {
  const { env, codes } = await paidTicket(3);
  setStock(env, 2);

  assert.equal((await coffee(env, { code: codes[0] })).result, 'ok');
  const second = await coffee(env, { code: codes[1] });
  assert.equal(second.result, 'ok');
  assert.equal(second.left, 0);

  const third = await coffee(env, { code: codes[2] });
  assert.equal(third.result, 'sold_out');
  assert.equal(third.stock, 2);
  assert.equal(row(env, 'SELECT coffee_at FROM tickets WHERE code = ?', codes[2]).coffee_at, null);
  assert.equal(rows(env, 'SELECT coffee_at FROM tickets WHERE coffee_at IS NOT NULL').length, 2, 'never over the stock');
});

test('coffee: someone who already took one is told so even after the stock runs out', async () => {
  const { env, codes } = await paidTicket(2);
  setStock(env, 1);
  assert.equal((await coffee(env, { code: codes[0] })).result, 'ok');

  // Stock is gone, but this QR's own history is the more useful answer.
  const again = await coffee(env, { code: codes[0] }, TOKEN, NOW + 300);
  assert.equal(again.result, 'already_taken');
  assert.equal((await coffee(env, { code: codes[1] })).result, 'sold_out');
});

test('coffee: a cancelled ticket gets nothing, and a junk code is invalid', async () => {
  const { env, codes } = await paidTicket(2);
  env.DB.raw.prepare("UPDATE tickets SET status = 'void' WHERE code = ?").run(codes[0]);

  assert.equal((await coffee(env, { code: codes[0] })).result, 'void');
  assert.equal(row(env, 'SELECT coffee_at FROM tickets WHERE code = ?', codes[0]).coffee_at, null);
  assert.equal((await coffee(env, { code: 'UB-AAAAAAAAAAAAAAAA' })).result, 'invalid');
  assert.equal((await coffee(env, { code: "x' OR 1=1" })).result, 'invalid');
});

test('coffee: a ticket for another run is refused when a run is named', async () => {
  const { env, codes } = await paidTicket();
  const wrong = await coffee(env, { code: codes[0], event_slug: 'some-other-run' });
  assert.equal(wrong.result, 'wrong_event');
  assert.equal(row(env, 'SELECT coffee_at FROM tickets').coffee_at, null);
});

test('coffee: with no stock set it falls back to 80', async () => {
  const { env, codes } = await paidTicket();
  const r = await coffee(env, { code: codes[0] });
  assert.equal(r.stock, 80);
  assert.equal(r.left, 79);
});

test('coffee counts: the scanner can read the running total before it scans anything', async () => {
  const { env, codes } = await paidTicket(3);
  const slug = EVENT.slug;
  const counts = async (q = `?event_slug=${slug}`, headers = TOKEN) => {
    const res = await eh.handleAdminCoffeeStats({ request: new Request(`https://x/api/admin/coffee${q}`, { headers }), env });
    return { http: res.status, ...(await res.json()) };
  };

  assert.equal((await counts(`?event_slug=${slug}`, {})).http, 401, 'needs the admin token');

  const before = await counts();
  assert.deepEqual([before.taken, before.stock, before.left, before.tickets], [0, 80, 80, 3]);

  await coffee(env, { code: codes[0] });
  const after = await counts();
  assert.equal(after.taken, 1);
  assert.equal(after.left, 79);

  // A cancelled ticket drops out of the denominator but not out of what has gone.
  env.DB.raw.prepare("UPDATE tickets SET status = 'void' WHERE code = ?").run(codes[2]);
  assert.equal((await counts()).tickets, 2);
});

test('coffee counts: every scan answer carries the fresh total, refusals included', async () => {
  const { env, codes } = await paidTicket(2);
  assert.equal((await coffee(env, { code: codes[0] })).taken, 1);
  assert.equal((await coffee(env, { code: codes[0] }, TOKEN, NOW + 60)).taken, 1, 'a refused repeat still reports the real total');
  assert.equal((await coffee(env, { code: codes[1] })).taken, 2);
});

/* ──────────────────────── coffee: who is entitled ──────────────────────── */

const setNoTags = (env, list) =>
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('coffee_no_tags', ?)").run(list);
const tagOrder = (env, tag) => env.DB.raw.prepare('UPDATE orders SET tag = ?').run(tag);
const allow = async (env, code, on, headers = TOKEN) => {
  const res = await eh.handleAdminCoffeeAllow({ request: jsonRequest('https://x/api/admin/coffee/allow', { code, on }, headers), env, now: NOW });
  return { http: res.status, ...(await res.json()) };
};

test('coffee: a volunteer is refused, and the stock is not touched', async () => {
  const { env, codes } = await paidTicket();
  tagOrder(env, 'volunteer');

  const r = await coffee(env, { code: codes[0] });
  assert.equal(r.result, 'not_eligible');
  assert.equal(r.tag, 'volunteer');
  assert.equal(r.taken, 0, 'nothing was handed over');
  assert.equal(row(env, 'SELECT coffee_at FROM tickets').coffee_at, null);
});

test('coffee: every other tag still gets one', async () => {
  for (const tag of ['general', 'playo', 'influencer', 'sponsor', 'dj']) {
    const { env, codes } = await paidTicket();
    tagOrder(env, tag);
    assert.equal((await coffee(env, { code: codes[0] })).result, 'ok', `${tag} should get a coffee`);
  }
});

test('coffee: the no-coffee list is configurable, and an empty list lets everyone through', async () => {
  const a = await paidTicket();
  tagOrder(a.env, 'sponsor');
  setNoTags(a.env, 'volunteer,sponsor');
  assert.equal((await coffee(a.env, { code: a.codes[0] })).result, 'not_eligible');

  const b = await paidTicket();
  tagOrder(b.env, 'volunteer');
  setNoTags(b.env, '');
  assert.equal((await coffee(b.env, { code: b.codes[0] })).result, 'ok', 'no list = nobody is excluded');
});

test('coffee: one volunteer can be let through, and their own QR then works', async () => {
  const { env, codes } = await paidTicket();
  tagOrder(env, 'volunteer');
  assert.equal((await coffee(env, { code: codes[0] })).result, 'not_eligible');

  assert.equal((await allow(env, codes[0], true)).eligible, true);
  const r = await coffee(env, { code: codes[0] }, TOKEN, NOW + 60);
  assert.equal(r.result, 'ok', 'the same code, no reissue');
  assert.equal(row(env, 'SELECT coffee_at FROM tickets').coffee_at, NOW + 60);

  // And once taken it is still one coffee, allowed or not.
  assert.equal((await coffee(env, { code: codes[0] }, TOKEN, NOW + 120)).result, 'already_taken');
});

test('coffee: one person can be shut out even though their tag is fine', async () => {
  const { env, codes } = await paidTicket();
  tagOrder(env, 'playo');
  assert.equal((await allow(env, codes[0], false)).eligible, false);
  assert.equal((await coffee(env, { code: codes[0] })).result, 'not_eligible');
  assert.equal(row(env, 'SELECT coffee_at FROM tickets').coffee_at, null);
});

test('coffee: handing the decision back to the tag works both ways', async () => {
  const { env, codes } = await paidTicket();
  tagOrder(env, 'volunteer');
  await allow(env, codes[0], true);
  await allow(env, codes[0], null);
  assert.equal(row(env, 'SELECT coffee_ok FROM tickets').coffee_ok, null);
  assert.equal((await coffee(env, { code: codes[0] })).result, 'not_eligible', 'back under the volunteer rule');
});

test('coffee allow: needs the admin token and a real code', async () => {
  const { env, codes } = await paidTicket();
  assert.equal((await allow(env, codes[0], true, {})).http, 401);
  assert.equal((await allow(env, 'UB-AAAAAAAAAAAAAAAA', true)).http, 404);
  assert.equal(row(env, 'SELECT coffee_ok FROM tickets').coffee_ok, null);
});

test('coffee: re-tagging someone in the app changes their coffee with nothing reissued', async () => {
  const { env, codes } = await paidTicket();
  tagOrder(env, 'volunteer');
  assert.equal((await coffee(env, { code: codes[0] })).result, 'not_eligible');
  tagOrder(env, 'general');
  assert.equal((await coffee(env, { code: codes[0] }, TOKEN, NOW + 60)).result, 'ok');
});
