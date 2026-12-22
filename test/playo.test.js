import test from 'node:test';
import assert from 'node:assert/strict';
import * as at from './api/admin_tools.js';
import * as eh from './api/events.js';
import { makeEnv, NOW, DAY, SECRETS } from './helpers.js';

const TOKEN = { authorization: `Bearer ${SECRETS.ADMIN_TOKEN}` };
const newEnv = () => makeEnv({ RESEND_API_KEY: 're_test_key' });
const rows = (env, sql) => env.DB.raw.prepare(sql).all().map((r) => ({ ...r }));
const one = (env, sql) => { const r = env.DB.raw.prepare(sql).get(); return r ? { ...r } : null; };

function fakeNet() {
  const emails = [];
  const reply = (s, d) => new Response(JSON.stringify(d), { status: s });
  const fn = async (url, init) => {
    if (url === 'https://api.resend.com/emails') { emails.push(JSON.parse(init.body)); return reply(200, { id: 'em_' + emails.length }); }
    return reply(404, {});
  };
  fn.emails = emails; return fn;
}

const EVENT = { slug: 'the-final-rave', title: 'The Final Rave', starts_at: NOW + 7 * DAY, status: 'published', capacity: 0, max_per_order: 4, ticket_types: [{ name: 'General', price_rupees: 250 }] };
async function createEvent(env) {
  const request = new Request('https://x/api/admin/events', { method: 'POST', headers: { 'content-type': 'application/json', ...TOKEN }, body: JSON.stringify(EVENT) });
  return (await eh.handleAdminEventSave({ request, env, params: {}, now: NOW })).status;
}
async function importBuyers(env, net, buyers, send = false) {
  const request = new Request('https://x/api/admin/events/the-final-rave/playo-import', { method: 'POST', headers: { 'content-type': 'application/json', ...TOKEN }, body: JSON.stringify({ buyers, send }) });
  const res = await at.handleAdminPlayoImport({ request, env, params: { slug: 'the-final-rave' }, fetchFn: net, now: NOW });
  return { http: res.status, ...(await res.json()) };
}
async function sendAll(env, net) {
  const request = new Request('https://x/api/admin/events/the-final-rave/playo-send', { method: 'POST', headers: { 'content-type': 'application/json', ...TOKEN }, body: '{}' });
  const res = await at.handleAdminPlayoSend({ request, env, params: { slug: 'the-final-rave' }, fetchFn: net, now: NOW, sleep: async () => {} });
  return { http: res.status, ...(await res.json()) };
}

test('Playo import: issues held QR tickets, derives name from email, dedupes, then sends all', async () => {
  const env = newEnv();
  const net = fakeNet();
  assert.equal(await createEvent(env), 201);

  const r1 = await importBuyers(env, net, [
    { name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210' },
    { name: '', email: 'ravi@example.com', phone: '9811112222' },  // no name → derived from email
    { email: '', phone: '' },                                      // junk row → failed, not imported
  ], false);
  assert.equal(r1.imported, 2);
  assert.equal(r1.failed, 1);

  assert.equal(rows(env, "SELECT 1 FROM tickets").length, 2);
  assert.equal(rows(env, "SELECT 1 FROM orders WHERE source='playo'").length, 2);
  assert.equal(one(env, "SELECT amount FROM orders WHERE buyer_email='asha@example.com'").amount, 0); // Playo paid, not us
  assert.equal(one(env, "SELECT t.holder_name FROM tickets t JOIN orders o ON o.id=t.order_id WHERE o.buyer_email='ravi@example.com'").holder_name, 'ravi');
  assert.equal(net.emails.length, 0); // emails held until "Send all"

  // Re-import the same people → deduped by phone, no extra tickets.
  const r2 = await importBuyers(env, net, [{ name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210' }], false);
  assert.equal(r2.imported, 0);
  assert.equal(r2.skipped, 1);
  assert.equal(rows(env, 'SELECT 1 FROM tickets').length, 2);

  // Send all → both emailed exactly once.
  const s = await sendAll(env, net);
  assert.equal(s.sent, 2);
  assert.equal(s.total, 2);
  assert.equal(net.emails.length, 2);

  // A second send finds nothing left to send.
  const again = await sendAll(env, net);
  assert.equal(again.total, 0);
  assert.equal(net.emails.length, 2);
});

test('Playo import with send:true emails immediately', async () => {
  const env = newEnv();
  const net = fakeNet();
  await createEvent(env);
  const r = await importBuyers(env, net, [{ name: 'Sam', email: 'sam@example.com', phone: '9000000001' }], true);
  assert.equal(r.imported, 1);
  assert.equal(net.emails.length, 1);
});
