import test from 'node:test';
import assert from 'node:assert/strict';
import * as handlers from './api/membership.js';
import * as eh from './api/events.js';
import * as ah from './api/admin_tools.js';
import * as sh from './api/reports.js';
import { istDayWindow, buildSummary, formatSummary } from '../functions/_lib/reports/summary.js';
import { hmacHex } from '../functions/_lib/razorpay/signatures.js';
import { makeEnv, jsonRequest, webhookRequest, charged, subscriptionEvent, paymentFailed, NOW, DAY, SECRETS } from './helpers.js';

const OWNER = 'owner@example.com';
const TOKEN = { authorization: `Bearer ${SECRETS.ADMIN_TOKEN}` };
const START = NOW + 7 * DAY;
const row = (env, sql, ...p) => ({ ...env.DB.raw.prepare(sql).get(...p) });
const rows = (env, sql, ...p) => env.DB.raw.prepare(sql).all(...p).map((r) => ({ ...r }));

function fakeNet({ failEmailTo = null } = {}) {
  const calls = { emails: [] };
  let orders = 0, subs = 0;
  const reply = (status, data) => new Response(JSON.stringify(data), { status });
  const fn = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.endsWith('/v1/orders') && init.method === 'POST') { orders += 1; return reply(200, { id: `order_T${String(orders).padStart(6, '0')}` }); }
    if (url.endsWith('/v1/subscriptions') && init.method === 'POST') { subs += 1; return reply(200, { id: `sub_TEST${String(subs).padStart(6, '0')}` }); }
    if (url === 'https://api.resend.com/emails') {
      if (failEmailTo && body.to.includes(failEmailTo)) return reply(403, { message: 'Domain not verified' });
      calls.emails.push(body);
      return reply(200, { id: 'em' });
    }
    return reply(404, {});
  };
  fn.calls = calls;
  fn.emails = () => calls.emails;
  fn.toOwner = () => calls.emails.filter((m) => m.to.includes(OWNER));
  fn.toBuyers = () => calls.emails.filter((m) => !m.to.includes(OWNER));
  return fn;
}

const EVENT = {
  slug: 'run-rave', title: 'Run Rave', location_name: 'PCMC, Pune', location_address: 'Sector 7, Nigdi', starts_at: START, capacity: 40, max_per_order: 4,
  ticket_types: [{ name: 'Standard', price_rupees: 300 }, { name: 'Basic', price_rupees: 200 }], status: 'published',
};
async function setup(extraEnv = {}, eventOver = {}) {
  const env = makeEnv({ RESEND_API_KEY: 're_test', EMAIL_DELAY_MS: '0', OWNER_EMAIL: OWNER, ...extraEnv });
  const res = await eh.handleAdminEventSave({ request: new Request('https://x/e', { method: 'POST', headers: { 'content-type': 'application/json', ...TOKEN }, body: JSON.stringify({ ...EVENT, ...eventOver }) }), env, params: {}, now: NOW });
  assert.equal(res.status, 201);
  return { env, net: fakeNet() };
}
const checkout = async (env, net, over = {}, now = NOW) => {
  const res = await eh.handleCheckout({
    request: jsonRequest('https://x/c', { name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210', items: [{ id: 't2', quantity: 1 }], ...over }),
    env, params: { slug: 'run-rave' }, fetchFn: net, now,
  });
  return { http: res.status, ...(await res.json()) };
};
async function verify(env, net, orderId, now = NOW, paymentId = `pay_${orderId}`) {
  const sig = await hmacHex(SECRETS.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`);
  const res = await eh.handleOrderVerify({ request: jsonRequest('https://x/v', { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig }), env, fetchFn: net, now });
  return { http: res.status, ...(await res.json()) };
}
const buy = async (env, net, over = {}, now = NOW) => { const o = await checkout(env, net, over, now); await verify(env, net, o.order_id, now); return o; };
const hook = async (env, net, event, opts, now = NOW) => (await handlers.handleWebhook({ request: await webhookRequest(event, opts), env, fetchFn: net, now })).json();
const orderPaid = (orderId, paymentId) => ({ event: 'order.paid', created_at: NOW, payload: { order: { entity: { id: orderId } }, payment: { entity: { id: paymentId } } } });

/* ───────────────────────────── instant booking alerts ───────────────────────────── */

test('booking alert: the owner is told who bought what, how much, and how many are sold', async () => {
  const { env, net } = await setup();
  await buy(env, net, { name: 'Asha Rao', phone: '9876543210', email: 'asha@example.com', items: [{ id: 't1', quantity: 1 }, { id: 't2', quantity: 2 }] });
  const mails = net.toOwner();
  assert.equal(mails.length, 1);
  const m = mails[0];
  assert.match(m.subject, /New booking: Asha Rao x3 for Run Rave/);
  assert.ok(m.subject.includes('₹700'));
  for (const piece of ['Basic x2, Standard x1', '₹700', 'Asha Rao', '9876543210', 'asha@example.com', '3 of 40 sold', '37 left']) {
    assert.ok(m.text.includes(piece), `owner email should contain "${piece}"`);
  }
  assert.equal(net.toBuyers().length, 1);                              // and the buyer still got their ticket
});

test('booking alert: running totals grow with each booking', async () => {
  const { env, net } = await setup();
  await buy(env, net, { phone: '9876543210', email: 'a@example.com' });
  await buy(env, net, { name: 'Ben Joseph', phone: '9123456780', email: 'b@example.com', items: [{ id: 't2', quantity: 2 }] });
  const last = net.toOwner().at(-1);
  assert.ok(last.text.includes('3 of 40 sold'));
});

test('booking alert: sent once even if the buyer verifies twice and the webhook also arrives', async () => {
  const { env, net } = await setup();
  const o = await checkout(env, net);
  await Promise.all([verify(env, net, o.order_id), verify(env, net, o.order_id)]);
  await hook(env, net, orderPaid(o.order_id, `pay_${o.order_id}`), { eventId: 'evt_1' });
  await hook(env, net, orderPaid(o.order_id, `pay_${o.order_id}`), { eventId: 'evt_2' });
  assert.equal(net.toOwner().length, 1);
  assert.equal(net.toBuyers().length, 1);
});

test('booking alert: a booking confirmed only by the webhook (buyer closed the page) still alerts the owner', async () => {
  const { env, net } = await setup();
  const o = await checkout(env, net);
  await hook(env, net, orderPaid(o.order_id, 'pay_X1'), { eventId: 'evt_w' });
  assert.equal(net.toOwner().length, 1);
  assert.ok(net.toOwner()[0].text.includes('pay_X1'));
});

test('booking alert: a member\'s free ticket is labelled as covered by the membership', async () => {
  const { env, net } = await setup();
  env.DB.raw.prepare("INSERT INTO members (phone, name, email, created_at, updated_at) VALUES ('9876543210', 'Meera', 'm@example.com', ?, ?)").run(NOW, NOW);
  env.DB.raw.prepare("INSERT INTO subscriptions (id, member_id, status, access_until, created_at, updated_at) VALUES ('sub_M', 1, 'active', ?, ?, ?)").run(NOW + 10 * DAY, NOW, NOW);
  await checkout(env, net, { name: 'Meera', phone: '9876543210', email: 'm@example.com' });
  const m = net.toOwner().at(-1);
  assert.ok(m.text.includes('covered by a monthly membership'));
  assert.match(m.subject, /free/);
});

test('booking alert: names are escaped in the email markup', async () => {
  const { env, net } = await setup();
  await buy(env, net, { name: '<script>alert(1)</script> Asha' });
  const m = net.toOwner()[0];
  assert.ok(!m.html.includes('<script>'));
  assert.ok(m.html.includes('&lt;script&gt;'));
});

test('booking alert: stays quiet when OWNER_EMAIL is missing or invalid, when switched off, and for tickets added by hand', async () => {
  for (const extra of [{ OWNER_EMAIL: undefined }, { OWNER_EMAIL: 'not-an-email' }, { OWNER_ALERTS: 'off' }]) {
    const { env, net } = await setup(extra);
    await buy(env, net);
    assert.equal(net.toOwner().length, 0, JSON.stringify(extra));
    assert.equal(net.toBuyers().length, 1);
  }
  const { env, net } = await setup();
  const res = await ah.handleAdminManualTicket({
    request: jsonRequest('https://x/m', { name: 'Vik', email: 'vik@example.com', phone: '9000000002', items: [{ id: 't2', quantity: 1 }], payment: 'comp' }, TOKEN),
    env, params: { slug: 'run-rave' }, fetchFn: net, now: NOW,
  });
  assert.equal(res.status, 201);
  assert.equal(net.toOwner().length, 0);
});

test('booking alert: if the owner email cannot be sent, the buyer still gets their ticket', async () => {
  const { env } = await setup();
  const net = fakeNet({ failEmailTo: OWNER });
  const o = await checkout(env, net);
  const done = await verify(env, net, o.order_id);
  assert.equal(done.http, 200);
  assert.equal(done.tickets.length, 1);
  assert.equal(done.email, 'sent');
  assert.equal(net.toOwner().length, 0);
});

test('booking alert: the OWNER_EMAIL setting tolerates stray spaces', async () => {
  const { env, net } = await setup({ OWNER_EMAIL: `  ${OWNER}\n` });
  await buy(env, net);
  assert.equal(net.toOwner().length, 1);
});

/* ───────────────────────────── membership alerts ───────────────────────────── */

async function member(env, net, phone = '9876543210', name = 'Meera Nair') {
  const res = await handlers.handleSubscribe({ request: jsonRequest('https://x/s', { name, email: 'meera@example.com', phone }), env, fetchFn: net, now: NOW });
  return (await res.json()).subscription_id;
}

test('membership alert: a first payment announces the new member; later renewals stay quiet', async () => {
  const { env, net } = await setup();
  const sub = await member(env, net);
  await hook(env, net, charged(sub, { paymentId: 'pay_1', paidCount: 1, currentEnd: NOW + 30 * DAY }));
  assert.equal(net.toOwner().length, 1);
  assert.match(net.toOwner()[0].subject, /New member joined: Meera Nair/);
  assert.ok(net.toOwner()[0].text.includes('9876543210'));

  await hook(env, net, charged(sub, { paymentId: 'pay_2', paidCount: 2, currentEnd: NOW + 60 * DAY, createdAt: NOW + 30 * DAY }));
  assert.equal(net.toOwner().length, 1);                              // renewal: no new alert
});

test('welcome email: a new member gets one hype email on their first payment only', async () => {
  const { env, net } = await setup();
  const sub = await member(env, net);
  const welcomes = () => net.emails().filter((m) => m.to.includes('meera@example.com'));
  await hook(env, net, charged(sub, { paymentId: 'pay_1', paidCount: 1, currentEnd: NOW + 30 * DAY }));
  assert.equal(welcomes().length, 1);
  assert.match(welcomes()[0].subject, /You're in, Meera/);
  assert.match(welcomes()[0].text, /free ticket|free spot/i);
  await hook(env, net, charged(sub, { paymentId: 'pay_2', paidCount: 2, currentEnd: NOW + 60 * DAY, createdAt: NOW + 30 * DAY }));
  assert.equal(welcomes().length, 1);                                  // renewals do not re-welcome
});

test('membership alert: failed renewal, stopped billing and cancellation each tell the owner', async () => {
  const { env, net } = await setup();
  const sub = await member(env, net);
  await hook(env, net, charged(sub, { paymentId: 'pay_1', currentEnd: NOW + 30 * DAY }));
  await hook(env, net, subscriptionEvent('subscription.pending', sub, { createdAt: NOW + 31 * DAY }));
  await hook(env, net, subscriptionEvent('subscription.halted', sub, { createdAt: NOW + 35 * DAY }));
  await hook(env, net, subscriptionEvent('subscription.cancelled', sub, { createdAt: NOW + 36 * DAY }));
  const subjects = net.toOwner().map((m) => m.subject);
  assert.match(subjects[1], /Membership payment failed: Meera Nair/);
  assert.match(subjects[2], /Membership stopped: Meera Nair/);
  assert.match(subjects[3], /Member cancelled: Meera Nair/);
});

test('membership alert: the same webhook delivered twice alerts once; no owner address means silence', async () => {
  const { env, net } = await setup();
  const sub = await member(env, net);
  const evt = charged(sub, { paymentId: 'pay_1', currentEnd: NOW + 30 * DAY });
  await hook(env, net, evt, { eventId: 'evt_same' });
  await hook(env, net, evt, { eventId: 'evt_same' });
  assert.equal(net.toOwner().length, 1);

  const quiet = await setup({ OWNER_EMAIL: undefined });
  const sub2 = await member(quiet.env, quiet.net);
  await hook(quiet.env, quiet.net, charged(sub2, { paymentId: 'pay_9', currentEnd: NOW + 30 * DAY }));
  assert.equal(quiet.net.toOwner().length, 0);
  assert.equal(quiet.net.calls.emails.length, 1);                      // only the member's own welcome
  assert.ok(quiet.net.calls.emails[0].to.includes('meera@example.com'));
});

/* ───────────────────────────── daily summary ───────────────────────────── */

const { from: DAY_START, to: DAY_END } = istDayWindow(NOW);

test('summary window: the day runs from midnight to midnight India time', () => {
  assert.equal(DAY_END - DAY_START, 86400);
  assert.ok(NOW >= DAY_START && NOW < DAY_END);
  const midnightIst = new Date((DAY_START + 19800) * 1000);
  assert.equal(midnightIst.getUTCHours(), 0);
  assert.equal(midnightIst.getUTCMinutes(), 0);
});

test('daily summary: counts only today, per run, with who booked, members, failures and cancellations', async () => {
  const { env, net } = await setup();
  await buy(env, net, { name: 'Yesterday Yash', phone: '9000000001', email: 'y@example.com' }, DAY_START - 1800);       // 23:30 IST yesterday: not today
  await buy(env, net, { name: 'Asha Rao', phone: '9876543210', email: 'a@example.com', items: [{ id: 't1', quantity: 1 }, { id: 't2', quantity: 1 }] }, DAY_START + 60);   // 00:01 IST today
  await buy(env, net, { name: 'Ben Joseph', phone: '9123456780', email: 'b@example.com', items: [{ id: 't2', quantity: 2 }] }, DAY_START + 7 * 3600);
  const sub = await member(env, net);
  await hook(env, net, charged(sub, { paymentId: 'pay_m1', paidCount: 1, createdAt: DAY_START + 3600, currentEnd: NOW + 30 * DAY }), {}, DAY_START + 3600);
  await hook(env, net, paymentFailed(sub, { paymentId: 'pay_f1', createdAt: DAY_START + 7200 }), {}, DAY_START + 7200);
  const o = row(env, "SELECT code FROM tickets WHERE holder_name = 'Ben Joseph' LIMIT 1");
  await ah.handleAdminTicketAction({ request: jsonRequest('https://x/c', { reason: 'x' }, TOKEN), env, params: { code: o.code, action: 'cancel' }, fetchFn: net, now: DAY_START + 9 * 3600 });

  const s = await buildSummary(env.DB, NOW);
  assert.equal(s.ticketsToday, 4);                    // Asha 2 + Ben 2; Yash (yesterday) excluded
  assert.equal(s.revenueToday, 30000 + 20000 + 40000);
  assert.equal(s.runs.length, 1);
  assert.equal(s.runs[0].totalSold, 4);               // 5 sold overall, minus Ben's cancelled ticket
  assert.equal(s.memberPayments.length, 1);
  assert.equal(s.failedMemberPayments, 1);
  assert.equal(s.cancelledTickets, 1);

  const text = formatSummary(s).body;
  for (const piece of ['Tickets sold today: 4 in 2 bookings', '₹900', 'Asha Rao: Basic x1, Standard x1', 'Ben Joseph: Basic x2', 'Total so far: 4 of 40', 'New members: Meera Nair', 'Failed membership payments today: 1', 'Tickets you cancelled today: 1', 'Coming up:']) {
    assert.ok(text.includes(piece), `summary should contain "${piece}"`);
  }
  assert.ok(!text.includes('Yesterday Yash'));
});

test('daily summary: sends one email to the owner; a quiet day with a run coming up still reports it', async () => {
  const { env, net } = await setup();
  const r = await sh.handleAdminSummaryNow({ request: new Request('https://x/sum', { method: 'POST', headers: TOKEN }), env, fetchFn: net, now: NOW });
  const out = await r.json();
  assert.equal(out.ok, true);
  assert.equal(out.to, 'o***@example.com');                         // address is masked in the response
  const mail = net.toOwner().at(-1);
  assert.ok(mail.text.includes('No ticket sales today.'));
  assert.ok(mail.text.includes('Run Rave'));
  assert.match(mail.subject, /0 tickets, ₹0/);
});

test('daily summary: nothing to report (no activity, nothing coming up) sends nothing', async () => {
  const { env, net } = await setup({}, { status: 'closed' });
  const out = await (await sh.handleAdminSummaryNow({ request: new Request('https://x/sum', { method: 'POST', headers: TOKEN }), env, fetchFn: net, now: NOW })).json();
  assert.equal(out.sent, false);
  assert.equal(net.toOwner().length, 0);
});

test('Email-me-now: needs the admin token, and explains when OWNER_EMAIL is missing', async () => {
  const { env, net } = await setup({ OWNER_EMAIL: undefined });
  const call = (headers) => sh.handleAdminSummaryNow({ request: new Request('https://x/sum', { method: 'POST', headers }), env, fetchFn: net, now: NOW });
  assert.equal((await call({})).status, 401);
  const r = await call(TOKEN);
  assert.equal(r.status, 409);
  assert.match((await r.json()).reason, /OWNER_EMAIL/);
});

test('summary timer endpoint: refuses without the shared secret, then works with it', async () => {
  const { env, net } = await setup();
  const call = (secret) => sh.handleDailySummary({ request: new Request('https://x/cron', { method: 'POST', headers: secret ? { 'x-cron-secret': secret } : {} }), env, fetchFn: net, now: NOW });
  assert.equal((await call('anything')).status, 503);                // not set up yet: no secret stored
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('cron_secret', 'right-secret-value-123')").run();
  assert.equal((await call()).status, 401);
  assert.equal((await call('wrong-secret')).status, 401);
  assert.equal(net.toOwner().length, 0);
  const ok = await call('right-secret-value-123');
  assert.equal(ok.status, 200);
  assert.equal(net.toOwner().length, 1);
  assert.equal(rows(env, "SELECT * FROM admin_log WHERE action = 'summary.daily'").length, 1);
});
