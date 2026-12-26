import test from 'node:test';
import assert from 'node:assert/strict';
import * as eh from './api/events.js';
import * as ah from './api/admin_tools.js';
import * as ev from '../functions/_lib/events/db.js';
import { hmacHex } from '../functions/_lib/razorpay/signatures.js';
import { makeEnv, jsonRequest, NOW, DAY, SECRETS } from './helpers.js';

const START = NOW + 7 * DAY;
const TOKEN = { authorization: `Bearer ${SECRETS.ADMIN_TOKEN}` };
const rows = (env, sql, ...p) => env.DB.raw.prepare(sql).all(...p).map((r) => ({ ...r }));
const row = (env, sql, ...p) => ({ ...env.DB.raw.prepare(sql).get(...p) });

/** Fake Razorpay (orders + an order's payments) and fake Resend. */
function fakeNet({ orderPayments = {}, paymentsFail = false, emailFails = false, failEmailTo = null } = {}) {
  const calls = { orders: [], emails: [] };
  let n = 0;
  const reply = (status, data) => new Response(JSON.stringify(data), { status });
  const fn = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.endsWith('/v1/orders') && init.method === 'POST') { calls.orders.push(body); n += 1; return reply(200, { id: `order_T${String(n).padStart(6, '0')}` }); }
    const m = url.match(/\/v1\/orders\/([^/]+)\/payments$/);
    if (m) return paymentsFail ? reply(500, { error: { description: 'Razorpay is down' } }) : reply(200, { items: orderPayments[m[1]] || [] });
    if (url === 'https://api.resend.com/emails') {
      calls.emails.push(body);
      if (emailFails || (failEmailTo && body.to.includes(failEmailTo))) return reply(403, { message: 'Domain not verified' });
      return reply(200, { id: 'em_1' });
    }
    return reply(404, {});
  };
  fn.calls = calls;
  return fn;
}

const EVENT = {
  slug: 'run-rave', title: 'Run Rave', description: 'Sunrise 5K', location_name: 'PCMC, Pune',
  location_address: 'Sector 7, Nigdi, Pune', map_url: 'https://maps.app.goo.gl/x', starts_at: START, capacity: 5, max_per_order: 4,
  ticket_types: [{ name: 'Standard', price_rupees: 300 }, { name: 'Basic', price_rupees: 200 }], status: 'published',
};
const newEnv = (extra = {}) => makeEnv({ RESEND_API_KEY: 're_test', EMAIL_DELAY_MS: '0', ...extra });

async function setup(opts = {}) {
  const env = newEnv(opts.env);
  const net = opts.net || fakeNet();
  const create = await eh.handleAdminEventSave({
    request: new Request('https://x/e', { method: 'POST', headers: { 'content-type': 'application/json', ...TOKEN }, body: JSON.stringify({ ...EVENT, ...(opts.event || {}) }) }),
    env, params: {}, now: NOW,
  });
  assert.equal(create.status, 201);
  return { env, net };
}

const checkout = async (env, net, over = {}, now = NOW) => {
  const res = await eh.handleCheckout({
    request: jsonRequest('https://x/c', { name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210', items: [{ id: 't2', quantity: 1 }], ...over }),
    env, params: { slug: 'run-rave' }, fetchFn: net, now,
  });
  return { http: res.status, ...(await res.json()) };
};
async function pay(env, net, orderId, paymentId = 'pay_T1') {
  const sig = await hmacHex(SECRETS.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`);
  const res = await eh.handleOrderVerify({
    request: jsonRequest('https://x/v', { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig }), env, fetchFn: net, now: NOW,
  });
  return { http: res.status, ...(await res.json()) };
}
/** A paid order with `qty` Basic tickets. */
async function bought(env, net, over = {}, qty = 1) {
  const out = await checkout(env, net, { items: [{ id: 't2', quantity: qty }], ...over });
  const done = await pay(env, net, out.order_id, `pay_${out.order_id}`);
  return { orderId: out.order_id, codes: done.tickets.map((t) => t.code) };
}

const headers = (t = TOKEN) => ({ 'content-type': 'application/json', ...t });
const ticketAction = async (env, code, action, body = {}, { token = TOKEN, net = fakeNet(), now = NOW } = {}) => {
  const res = await ah.handleAdminTicketAction({ request: new Request('https://x/t', { method: 'POST', headers: headers(token), body: JSON.stringify(body) }), env, params: { code, action }, fetchFn: net, now });
  return { http: res.status, ...(await res.json()) };
};
const scan = async (env, code, now = NOW) => {
  const res = await eh.handleAdminScan({ request: jsonRequest('https://x/s', { code }, TOKEN), env, now });
  return (await res.json()).result;
};
const taken = (env) => ev.seatsTaken(env.DB, 'run-rave', NOW);
const log = async (env) => (await (await ah.handleAdminLog({ request: new Request('https://x/l', { headers: TOKEN }), env })).json()).log;

/* ─────────────────────────────── cancel and restore a ticket ─────────────────────────────── */

test('cancel: the ticket stops working, the seat is freed, and the reason and action are recorded', async () => {
  const { env, net } = await setup({ event: { capacity: 2 } });
  const { codes } = await bought(env, net, {}, 2);
  assert.equal(await taken(env), 2);

  const out = await ticketAction(env, codes[0], 'cancel', { reason: 'Cannot attend' });
  assert.equal(out.http, 200);
  assert.equal(out.status, 'void');
  assert.equal(row(env, 'SELECT status, void_reason FROM tickets WHERE code = ?', codes[0]).void_reason, 'Cannot attend');
  assert.equal(await scan(env, codes[0]), 'void');                       // refused at the gate
  assert.equal(await taken(env), 1);                                      // seat freed for someone else
  assert.equal(await scan(env, codes[1]), 'ok');                          // the other ticket is untouched
  assert.equal((await log(env))[0].action, 'ticket.cancel');
});

test('cancel: a freed seat can be bought again by someone else', async () => {
  const { env, net } = await setup({ event: { capacity: 1 } });
  const { codes } = await bought(env, net);
  assert.equal((await checkout(env, net, { phone: '9123456780', email: 'b@example.com' })).http, 409);   // sold out
  await ticketAction(env, codes[0], 'cancel');
  assert.equal((await checkout(env, net, { phone: '9123456780', email: 'b@example.com' })).http, 200);
});

test('cancel: can email the buyer a notice; without the box ticked, no email', async () => {
  const { env, net } = await setup();
  const { codes } = await bought(env, net, {}, 2);
  const before = net.calls.emails.length;
  await ticketAction(env, codes[0], 'cancel', {}, { net });
  assert.equal(net.calls.emails.length, before);
  const out = await ticketAction(env, codes[1], 'cancel', { reason: 'Duplicate booking', notify: true }, { net });
  assert.equal(out.notice, 'sent');
  const mail = net.calls.emails.at(-1);
  assert.deepEqual(mail.to, ['asha@example.com']);
  assert.match(mail.subject, /Ticket cancelled/);
  assert.ok(mail.text.includes('Duplicate booking'));
});

test('cancel: refuses a ticket that is already checked in, already cancelled, unknown, or without the token', async () => {
  const { env, net } = await setup();
  const { codes } = await bought(env, net, {}, 2);
  await scan(env, codes[0]);
  assert.equal((await ticketAction(env, codes[0], 'cancel')).http, 409);                 // already inside
  await ticketAction(env, codes[1], 'cancel');
  assert.equal((await ticketAction(env, codes[1], 'cancel')).http, 409);                 // already cancelled
  assert.equal((await ticketAction(env, 'UB-AAAAAAAAAAAAAAAA', 'cancel')).http, 404);
  assert.equal((await ticketAction(env, codes[0], 'bogus')).http, 404);
  assert.equal((await ticketAction(env, codes[1], 'restore', {}, { token: {} })).http, 401);
});

test('restore: a cancelled ticket works again; a valid one cannot be "restored"', async () => {
  const { env, net } = await setup();
  const { codes } = await bought(env, net);
  await ticketAction(env, codes[0], 'cancel');
  assert.equal((await ticketAction(env, codes[0], 'restore')).http, 200);
  assert.equal(await scan(env, codes[0]), 'ok');
  assert.equal((await ticketAction(env, codes[0], 'restore')).http, 409);
});

test('delete: a ticket is removed for good, the seat is freed, and the empty order goes too', async () => {
  const { env, net } = await setup({ event: { capacity: 2 } });
  const { orderId, codes } = await bought(env, net, {}, 2);
  assert.equal(await taken(env), 2);

  const out = await ticketAction(env, codes[0], 'delete');
  assert.equal(out.http, 200);
  assert.equal(out.deleted, true);
  assert.equal(out.order_removed, false);                                 // order still has one ticket
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM tickets WHERE code = ?', codes[0]).n, 0);
  assert.equal(await taken(env), 1);                                      // seat freed
  assert.equal(await scan(env, codes[1]), 'ok');                          // the other ticket untouched
  assert.ok(row(env, 'SELECT id FROM orders WHERE id = ?', orderId));     // order kept while a ticket remains
  assert.equal((await log(env))[0].action, 'ticket.delete');

  const last = await ticketAction(env, codes[1], 'delete');
  assert.equal(last.order_removed, true);                                 // last ticket gone -> order removed
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM orders WHERE id = ?', orderId).n, 0);
});

test('delete: refuses an unknown ticket or a missing token', async () => {
  const { env, net } = await setup();
  const { codes } = await bought(env, net);
  assert.equal((await ticketAction(env, 'UB-AAAAAAAAAAAAAAAA', 'delete')).http, 404);
  assert.equal((await ticketAction(env, codes[0], 'delete', {}, { token: {} })).http, 401);
});

/* ─────────────────────────────── manual check-in (phone dead, no QR) ─────────────────────────────── */

test('manual check-in: marks them in, the scanner then says already used; undo lets them be scanned', async () => {
  const { env, net } = await setup();
  const { codes } = await bought(env, net);
  const a = await ticketAction(env, codes[0], 'checkin');
  assert.equal(a.http, 200);
  assert.equal(await scan(env, codes[0]), 'already_used');
  assert.equal((await ticketAction(env, codes[0], 'checkin')).http, 409);               // cannot check in twice
  assert.equal((await ticketAction(env, codes[0], 'undo-checkin')).http, 200);
  assert.equal(row(env, 'SELECT status, checked_in_at FROM tickets').status, 'valid');
  assert.equal((await ticketAction(env, codes[0], 'undo-checkin')).http, 409);          // not checked in any more
  assert.equal(await scan(env, codes[0]), 'ok');                                         // and the QR works again
});

test('manual check-in: a cancelled ticket cannot be checked in', async () => {
  const { env, net } = await setup();
  const { codes } = await bought(env, net);
  await ticketAction(env, codes[0], 'cancel');
  assert.equal((await ticketAction(env, codes[0], 'checkin')).http, 409);
});

/* ─────────────────────────────── name and email corrections ─────────────────────────────── */

test('rename: the name on a ticket can change (a friend comes instead); bad names are refused', async () => {
  const { env, net } = await setup();
  const { codes } = await bought(env, net);
  assert.equal((await ticketAction(env, codes[0], 'rename', { holder_name: '  Ravi   Kumar ' })).http, 200);
  assert.equal(row(env, 'SELECT holder_name FROM tickets').holder_name, 'Ravi Kumar');
  for (const holder_name of ['', 'A', 'x'.repeat(81), 'Bad\u0000Name', null]) {
    assert.equal((await ticketAction(env, codes[0], 'rename', { holder_name })).http, 400, String(holder_name));
  }
});

test('typo in the email: fix it, then resend, and the ticket goes to the corrected address', async () => {
  const { env, net } = await setup();
  const { orderId } = await bought(env, net, { email: 'asha@exmaple.com' });
  const upd = await ah.handleAdminOrderUpdate({ request: jsonRequest('https://x/u', { buyer_email: ' Asha@Example.com ' }, TOKEN), env, params: { id: orderId }, now: NOW });
  assert.equal(upd.status, 200);
  assert.equal(row(env, 'SELECT buyer_email FROM orders').buyer_email, 'asha@example.com');

  const res = await ah.handleAdminBulkResend({ request: jsonRequest('https://x/r', { order_ids: [orderId] }, TOKEN), env, fetchFn: net, now: NOW });
  assert.equal((await res.json()).sent, 1);
  assert.deepEqual(net.calls.emails.at(-1).to, ['asha@example.com']);
});

test('edit details: the buyer phone can be corrected, and a bad phone is refused', async () => {
  const { env, net } = await setup();
  const { orderId } = await bought(env, net, { phone: '9000000000' });
  const call = (body) => ah.handleAdminOrderUpdate({ request: jsonRequest('https://x/u', body, TOKEN), env, params: { id: orderId }, now: NOW });
  const upd = await call({ buyer_phone: '9123456789' });
  assert.equal(upd.status, 200);
  assert.equal(row(env, 'SELECT buyer_phone FROM orders').buyer_phone, '9123456789');
  assert.equal((await call({ buyer_phone: '123' })).status, 400);                   // bad phone refused
  assert.equal(row(env, 'SELECT buyer_phone FROM orders').buyer_phone, '9123456789'); // unchanged
});

test('email fix: invalid addresses and unknown orders are refused', async () => {
  const { env, net } = await setup();
  const { orderId } = await bought(env, net);
  const call = (id, body, t = TOKEN) => ah.handleAdminOrderUpdate({ request: jsonRequest('https://x/u', body, t), env, params: { id }, now: NOW });
  assert.equal((await call(orderId, { buyer_email: 'not-an-email' })).status, 400);
  assert.equal((await call('order_NOPE', { buyer_email: 'a@b.co' })).status, 404);
  assert.equal((await call(orderId, { buyer_email: 'a@b.co' }, {})).status, 401);
  assert.equal(row(env, 'SELECT buyer_email FROM orders').buyer_email, 'asha@example.com');
});

/* ─────────────────────────────── resend by ticking people ─────────────────────────────── */

const bulk = async (env, net, order_ids, token = TOKEN) => {
  const res = await ah.handleAdminBulkResend({ request: jsonRequest('https://x/r', { order_ids }, token), env, fetchFn: net, now: NOW });
  return { http: res.status, ...(await res.json()) };
};

test('bulk resend: emails each ticked order once and reports each result', async () => {
  const { env, net } = await setup();
  const a = await bought(env, net, { email: 'a@example.com', phone: '9876543210' });
  const b = await bought(env, net, { email: 'b@example.com', phone: '9123456780' });
  const before = net.calls.emails.length;
  const out = await bulk(env, net, [a.orderId, b.orderId, a.orderId]);              // duplicates ignored
  assert.equal(out.sent, 2);
  assert.equal(net.calls.emails.length - before, 2);
  assert.deepEqual(net.calls.emails.slice(before).map((m) => m.to[0]).sort(), ['a@example.com', 'b@example.com']);
});

test('bulk resend: one failure does not stop the others, and unknown or unpaid orders are reported', async () => {
  const net = fakeNet({ failEmailTo: 'bad@example.com' });
  const { env } = await setup({ net });
  const good = await bought(env, net, { email: 'ok@example.com', phone: '9876543210' });
  const bad = await bought(env, net, { email: 'bad@example.com', phone: '9123456780' });
  const unpaid = await checkout(env, net, { phone: '9000000001', email: 'c@example.com' });
  const out = await bulk(env, net, [bad.orderId, good.orderId, unpaid.order_id, 'order_GHOST']);
  assert.equal(out.sent, 1);
  assert.equal(out.failed, 3);
  const by = Object.fromEntries(out.results.map((r) => [r.order_id, r.email]));
  assert.equal(by[good.orderId], 'sent');
  assert.equal(by[bad.orderId], 'failed');
  assert.equal(by[unpaid.order_id], 'not_found');
  assert.equal(by.order_GHOST, 'not_found');
  assert.equal(row(env, 'SELECT email_status FROM orders WHERE id = ?', bad.orderId).email_status, 'failed');
});

test('bulk resend: cancelled tickets are left out of the email, and an order of only cancelled tickets is skipped', async () => {
  const { env, net } = await setup();
  const { orderId, codes } = await bought(env, net, {}, 2);
  await ticketAction(env, codes[0], 'cancel');
  await bulk(env, net, [orderId]);
  const mail = net.calls.emails.at(-1);
  assert.ok(!mail.html.includes(codes[0]));
  assert.ok(mail.html.includes(codes[1]));

  await ticketAction(env, codes[1], 'cancel');
  const before = net.calls.emails.length;
  const out = await bulk(env, net, [orderId]);
  assert.equal(out.results[0].email, 'skipped');
  assert.equal(net.calls.emails.length, before);
});

test('bulk resend: needs the token and a sensible list', async () => {
  const { env, net } = await setup();
  assert.equal((await bulk(env, net, ['order_X'], {})).http, 401);
  assert.equal((await bulk(env, net, [])).http, 400);
  assert.equal((await bulk(env, net, 'nope')).http, 400);
  assert.equal((await bulk(env, net, Array.from({ length: 101 }, (_, i) => `order_${i}`))).http, 400);
});

test('bulk resend: waits between emails so a free email plan is not overloaded', async () => {
  const { env, net } = await setup({ env: { EMAIL_DELAY_MS: '600' } });
  const a = await bought(env, net, { email: 'a@example.com', phone: '9876543210' });
  const b = await bought(env, net, { email: 'b@example.com', phone: '9123456780' });
  const waits = [];
  const res = await ah.handleAdminBulkResend({ request: jsonRequest('https://x/r', { order_ids: [a.orderId, b.orderId] }, TOKEN), env, fetchFn: net, sleep: async (ms) => { waits.push(ms); }, now: NOW });
  assert.equal(res.status, 200);
  assert.deepEqual(waits, [600]);                        // one pause between two emails
});

/* ─────────────────────────────── add a ticket by hand ─────────────────────────────── */

const manual = async (env, net, body, { slug = 'run-rave', token = TOKEN } = {}) => {
  const res = await ah.handleAdminManualTicket({ request: jsonRequest('https://x/m', body, token), env, params: { slug }, fetchFn: net, now: NOW });
  return { http: res.status, ...(await res.json()) };
};
const person = (over = {}) => ({ name: 'Volunteer Vik', email: 'vik@example.com', phone: '9000000002', items: [{ id: 't2', quantity: 1 }], payment: 'comp', ...over });

test('manual ticket: cash payment is counted as revenue, the ticket is issued and emailed', async () => {
  const { env, net } = await setup();
  const out = await manual(env, net, person({ payment: 'cash', items: [{ id: 't1', quantity: 1 }, { id: 't2', quantity: 1 }], note: 'Paid at gate' }));
  assert.equal(out.http, 201);
  assert.equal(out.tickets.length, 2);
  const o = row(env, 'SELECT * FROM orders');
  assert.equal(o.source, 'manual');
  assert.equal(o.amount, 50000);                              // 300 + 200
  assert.equal(o.status, 'paid');
  assert.equal(o.payment_id, 'manual-cash');
  assert.equal(o.note, 'Paid at gate');
  assert.equal(net.calls.emails.length, 1);
  assert.equal(await scan(env, out.tickets[0].code), 'ok');   // works at the gate like any other
  assert.equal((await log(env))[0].action, 'ticket.manual');
});

test('tag: manual add stores the tag, and an order can be re-tagged later', async () => {
  const { env, net } = await setup();
  const out = await manual(env, net, person({ tag: 'influencer', send_email: false }));
  assert.equal(out.http, 201);
  assert.equal(row(env, 'SELECT tag FROM orders').tag, 'influencer');

  const upd = await ah.handleAdminOrderUpdate({ request: jsonRequest('https://x/u', { tag: 'general' }, TOKEN), env, params: { id: out.order_id }, now: NOW });
  assert.equal(upd.status, 200);
  assert.equal((await upd.json()).tag, 'general');
  assert.equal(row(env, 'SELECT tag FROM orders').tag, 'general');
  assert.equal((await log(env))[0].action, 'order.tag');
});

test('tag: defaults to general, keeps any real tag, and refuses junk', async () => {
  const { env, net } = await setup();
  await manual(env, net, person());                                  // no tag
  assert.equal(row(env, 'SELECT tag FROM orders').tag, 'general');

  // Every tag is honoured, not collapsed: the coffee rule reads it, so volunteer must survive.
  const vol = await manual(env, net, person({ tag: 'volunteer', phone: '9000000003', email: 'x@example.com' }));
  assert.equal(row(env, 'SELECT tag FROM orders WHERE id = ?', vol.order_id).tag, 'volunteer');

  const vip = await manual(env, net, person({ tag: 'VIP', phone: '9000000004', email: 'y@example.com' }));
  assert.equal(row(env, 'SELECT tag FROM orders WHERE id = ?', vip.order_id).tag, 'vip', 'lower-cased, not thrown away');

  const junk = await manual(env, net, person({ tag: 'not a tag!!', phone: '9000000005', email: 'z@example.com' }));
  assert.equal(row(env, 'SELECT tag FROM orders WHERE id = ?', junk.order_id).tag, 'general', 'junk still falls back');
});

test('manual ticket: complimentary is free, and sending the email is optional', async () => {
  const { env, net } = await setup();
  const out = await manual(env, net, person({ send_email: false }));
  assert.equal(out.http, 201);
  assert.equal(row(env, 'SELECT amount, email_status FROM orders').amount, 0);
  assert.equal(row(env, 'SELECT email_status FROM orders').email_status, 'none');
  assert.equal(net.calls.emails.length, 0);
});

test('manual ticket: refuses bad people, bad ticket types, a missing payment choice, unknown run, or no token', async () => {
  const { env, net } = await setup();
  assert.equal((await manual(env, net, person({ email: 'bad' }))).http, 400);
  assert.equal((await manual(env, net, person({ items: [{ id: 't9', quantity: 1 }] }))).http, 400);
  assert.equal((await manual(env, net, person({ items: [{ id: 't1', quantity: 0 }] }))).http, 400);
  assert.equal((await manual(env, net, person({ payment: undefined }))).http, 400);
  assert.equal((await manual(env, net, person({ payment: 'free-for-all' }))).http, 400);
  assert.equal((await manual(env, net, person(), { slug: 'ghost' })).http, 404);
  assert.equal((await manual(env, net, person(), { token: {} })).http, 401);
  assert.equal(rows(env, 'SELECT * FROM orders').length, 0);
});

test('manual ticket: shows up in the attendee list marked as manual, and takes a seat', async () => {
  const { env, net } = await setup({ event: { capacity: 3 } });
  await manual(env, net, person({ items: [{ id: 't2', quantity: 2 }] }));
  assert.equal(await taken(env), 2);
  const res = await eh.handleAdminAttendees({ request: new Request('https://x/a', { headers: TOKEN }), env, params: { slug: 'run-rave' } });
  const data = await res.json();
  assert.equal(data.attendees.length, 2);
  assert.equal(data.attendees[0].source, 'manual');
  assert.equal(data.attendees[0].note, 'Complimentary');
});

/* ─────────────────────────────── paid but no ticket (rescue) ─────────────────────────────── */

const reconcile = async (env, net, id, token = TOKEN) => {
  const res = await ah.handleAdminReconcile({ request: new Request('https://x/rc', { method: 'POST', headers: headers(token), body: '{}' }), env, params: { id }, fetchFn: net, now: NOW });
  return { http: res.status, ...(await res.json()) };
};

test('rescue: Razorpay says it was paid, so the missing tickets are issued and emailed', async () => {
  const { env, net: base } = await setup();
  const first = await checkout(env, base, { items: [{ id: 't1', quantity: 2 }] });            // started, browser closed, webhook missed
  const net = fakeNet({ orderPayments: { [first.order_id]: [{ id: 'pay_FAIL', status: 'failed' }, { id: 'pay_OK', status: 'captured' }] } });
  assert.equal(row(env, 'SELECT status FROM orders').status, 'created');

  const out = await reconcile(env, net, first.order_id);
  assert.equal(out.paid, true);
  assert.equal(out.tickets, 2);
  assert.equal(row(env, 'SELECT status, payment_id FROM orders').payment_id, 'pay_OK');
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 2);
  assert.equal(net.calls.emails.length, 1);

  const again = await reconcile(env, net, first.order_id);                                   // second click changes nothing
  assert.equal(again.already, true);
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 2);
  assert.equal(net.calls.emails.length, 1);
  assert.equal((await log(env))[0].action, 'order.reconcile');
});

test('rescue: if Razorpay never got the money, nothing is issued', async () => {
  const { env, net: base } = await setup();
  const first = await checkout(env, base);
  const net = fakeNet({ orderPayments: { [first.order_id]: [{ id: 'pay_X', status: 'failed' }] } });
  const out = await reconcile(env, net, first.order_id);
  assert.equal(out.paid, false);
  assert.deepEqual(out.payments, ['failed']);
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 0);
  assert.equal(row(env, 'SELECT status FROM orders').status, 'created');
});

test('rescue: Razorpay down, unknown order, or no token', async () => {
  const { env, net: base } = await setup();
  const first = await checkout(env, base);
  const down = await reconcile(env, fakeNet({ paymentsFail: true }), first.order_id);
  assert.equal(down.http, 500);
  assert.match(down.detail, /Razorpay is down/);
  assert.equal((await reconcile(env, base, 'order_GHOST')).http, 404);
  assert.equal((await reconcile(env, base, first.order_id, {})).http, 401);
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 0);
});

test('stuck orders: lists unpaid checkouts older than 10 minutes, not fresh, free or paid ones', async () => {
  const { env, net } = await setup();
  await checkout(env, net, { phone: '9876543210' });                                            // will be old
  await bought(env, net, { phone: '9123456780', email: 'p@example.com' });                      // paid: not stuck
  const list = async (now) => (await (await ah.handleAdminStuckOrders({ request: new Request('https://x/s', { headers: TOKEN }), env, now })).json()).orders;
  assert.equal((await list(NOW + 60)).length, 0);                                               // too fresh
  const later = await list(NOW + 30 * 60);
  assert.equal(later.length, 1);
  assert.equal(later[0].buyer_phone, '9876543210');
  assert.equal((await list(NOW + 8 * DAY)).length, 0);                                          // very old: out of the window
  const noAuth = await ah.handleAdminStuckOrders({ request: new Request('https://x/s'), env, now: NOW });
  assert.equal(noAuth.status, 401);
});

const removeOrder = async (env, id, token = TOKEN) => {
  const res = await ah.handleAdminDeleteOrder({ request: new Request('https://x/del', { method: 'POST', headers: headers(token), body: '{}' }), env, params: { id }, now: NOW });
  return { http: res.status, ...(await res.json()) };
};

test('remove stuck order: an abandoned attempt is deleted, a paid order is never touched', async () => {
  const { env, net } = await setup();
  const abandoned = await checkout(env, net, { phone: '9876543210' });                           // started, never paid
  const paid = await bought(env, net, { phone: '9123456780', email: 'p@example.com' });           // real sale

  const out = await removeOrder(env, abandoned.order_id);
  assert.equal(out.deleted, true);
  assert.equal(rows(env, 'SELECT * FROM orders WHERE id = ?', abandoned.order_id).length, 0);
  assert.equal((await log(env))[0].action, 'order.delete');

  const guarded = await removeOrder(env, paid.orderId);                                           // paid order refused
  assert.equal(guarded.http, 409);
  assert.equal(rows(env, 'SELECT * FROM orders WHERE id = ?', paid.orderId).length, 1);
  assert.equal(rows(env, 'SELECT * FROM tickets').length, 1);                                     // its ticket survives

  assert.equal((await removeOrder(env, 'order_GHOST')).http, 404);                                // unknown order
  assert.equal((await removeOrder(env, abandoned.order_id, {})).http, 401);                        // no token
});

/* ─────────────────────────────── message everyone (rain, venue change) ─────────────────────────────── */

const message = async (env, net, body, { token = TOKEN, slug = 'run-rave' } = {}) => {
  const res = await ah.handleAdminMessage({ request: jsonRequest('https://x/msg', body, token), env, params: { slug }, fetchFn: net, now: NOW });
  return { http: res.status, ...(await res.json()) };
};

test('announcement: goes to each buyer once, skips cancelled-only orders, and is HTML-safe', async () => {
  const { env, net } = await setup();
  const a = await bought(env, net, { email: 'a@example.com', phone: '9876543210' }, 2);          // 2 tickets, 1 email
  const b = await bought(env, net, { email: 'b@example.com', phone: '9123456780' });
  const c = await bought(env, net, { email: 'c@example.com', phone: '9000000003' });
  await ticketAction(env, c.codes[0], 'cancel');                                                // c cancelled: no message
  const before = net.calls.emails.length;

  const out = await message(env, net, { subject: 'Start moved to 6 AM <b>', message: 'Rain expected.\n\nWe start at 6 AM <script>alert(1)</script>' });
  assert.equal(out.http, 200);
  assert.equal(out.sent, 2);
  const sent = net.calls.emails.slice(before);
  assert.deepEqual(sent.map((m) => m.to[0]).sort(), ['a@example.com', 'b@example.com']);
  assert.ok(!sent[0].html.includes('<script>'));
  assert.ok(sent[0].html.includes('&lt;script&gt;'));
  assert.equal((await log(env))[0].action, 'email.message');
});

test('announcement: can go to only the ticked orders', async () => {
  const { env, net } = await setup();
  const a = await bought(env, net, { email: 'a@example.com', phone: '9876543210' });
  const b = await bought(env, net, { email: 'b@example.com', phone: '9123456780' });
  const before = net.calls.emails.length;
  const out = await message(env, net, { subject: 'Hello', message: 'Just you', order_ids: [b.orderId] });
  assert.equal(out.sent, 1);
  assert.deepEqual(net.calls.emails.slice(before).map((m) => m.to[0]), ['b@example.com']);
});

test('announcement: refuses empty or oversized text, nobody to send to, unknown run, and no token', async () => {
  const { env, net } = await setup();
  assert.equal((await message(env, net, { subject: 'Hi there', message: 'Body here' })).http, 409);   // nobody has bought yet
  await bought(env, net);
  assert.equal((await message(env, net, { subject: '', message: 'Body here' })).http, 400);
  assert.equal((await message(env, net, { subject: 'OK subject', message: '' })).http, 400);
  assert.equal((await message(env, net, { subject: 'OK subject', message: 'x'.repeat(5001) })).http, 400);
  assert.equal((await message(env, net, { subject: 'OK subject', message: 'Body here' }, { slug: 'ghost' })).http, 404);
  assert.equal((await message(env, net, { subject: 'OK subject', message: 'Body here' }, { token: {} })).http, 401);
});

test('announcement: one failed address is reported and the rest still go out', async () => {
  const net = fakeNet({ failEmailTo: 'bad@example.com' });
  const { env } = await setup({ net });
  await bought(env, net, { email: 'ok@example.com', phone: '9876543210' });
  await bought(env, net, { email: 'bad@example.com', phone: '9123456780' });
  const out = await message(env, net, { subject: 'Heads up', message: 'Change of plan' });
  assert.equal(out.sent, 1);
  assert.equal(out.failed, 1);
  assert.equal(out.ok, false);
});

/* ─────────────────────────────── activity log ─────────────────────────────── */

test('activity log: records admin actions newest first, and needs the token', async () => {
  const { env, net } = await setup();
  const { codes } = await bought(env, net);
  await ticketAction(env, codes[0], 'rename', { holder_name: 'New Name' });
  await ticketAction(env, codes[0], 'cancel', { reason: 'test' });
  const entries = await log(env);
  assert.deepEqual(entries.slice(0, 2).map((e) => e.action), ['ticket.cancel', 'ticket.rename']);
  assert.equal(entries[0].target, codes[0]);
  const noAuth = await ah.handleAdminLog({ request: new Request('https://x/l'), env });
  assert.equal(noAuth.status, 401);
});

test('attendee list carries what the admin screen needs: cancel reason, source, order id', async () => {
  const { env, net } = await setup();
  const { codes, orderId } = await bought(env, net);
  await ticketAction(env, codes[0], 'cancel', { reason: 'No show' });
  const data = await (await eh.handleAdminAttendees({ request: new Request('https://x/a', { headers: TOKEN }), env, params: { slug: 'run-rave' } })).json();
  const a = data.attendees[0];
  assert.equal(a.status, 'void');
  assert.equal(a.void_reason, 'No show');
  assert.equal(a.source, 'online');
  assert.equal(a.order_id, orderId);
});

test('race guard: even if a scan lands just before a cancel, a checked-in ticket is never voided by the database', async () => {
  const { env, net } = await setup();
  const { codes } = await bought(env, net);
  await scan(env, codes[0]);                                           // person walks in
  assert.equal(await ev.voidTicket(env.DB, codes[0], 'late cancel', NOW), false);
  assert.equal(row(env, 'SELECT status FROM tickets').status, 'used');
});
