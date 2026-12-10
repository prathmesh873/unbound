import test from 'node:test';
import assert from 'node:assert/strict';
import * as handlers from './api/membership.js';
import {
  makeEnv, fakeRazorpay, enroll, webhookRequest, charged, paymentFailed, subscriptionEvent,
  NOW, DAY, MONTH, SECRETS,
} from './helpers.js';

const TOKEN = { authorization: `Bearer ${SECRETS.ADMIN_TOKEN}` };

const get = (path, headers = TOKEN) => new Request(`https://x${path}`, { headers });
const members = (env, path = '/api/admin/members', headers = TOKEN, now = NOW) =>
  handlers.handleAdminMembers({ request: get(path, headers), env, now });
const lookup = (env, phone, headers = TOKEN, now = NOW) =>
  handlers.handleAdminLookup({ request: get(`/api/admin/lookup?phone=${encodeURIComponent(phone)}`, headers), env, now });

async function hook(env, event) {
  await handlers.handleWebhook({ request: await webhookRequest(event), env, now: NOW });
}

/** Four people: active, never paid, expired, cancelled-and-lapsed. */
async function seed() {
  const env = makeEnv(); const rz = fakeRazorpay();
  const asha = await enroll(env, handlers, rz, { name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210' });
  const ben = await enroll(env, handlers, rz, { name: 'Ben Joseph', email: 'ben@example.com', phone: '9123456780' });
  const cara = await enroll(env, handlers, rz, { name: 'Cara Dsouza', email: 'cara@example.com', phone: '9988776655' });
  const dev = await enroll(env, handlers, rz, { name: 'Dev Patel', email: 'dev@example.com', phone: '8877665544' });

  await hook(env, charged(asha.subscription_id, { paymentId: 'pay_A', currentEnd: NOW + MONTH }));
  await hook(env, charged(cara.subscription_id, { paymentId: 'pay_C', currentEnd: NOW - DAY, createdAt: NOW - MONTH }));
  await hook(env, charged(dev.subscription_id, { paymentId: 'pay_D', currentEnd: NOW - 2 * DAY, createdAt: NOW - MONTH }));
  await hook(env, subscriptionEvent('subscription.cancelled', dev.subscription_id, { createdAt: NOW - 3 * DAY }));
  await hook(env, paymentFailed(cara.subscription_id, { paymentId: 'pay_C_FAIL', createdAt: NOW - DAY }));
  return { env, asha, ben, cara, dev };
}

/* ─────────────────────────────────── auth ──────────────────────────────────────── */

test('admin endpoints reject missing, wrong and malformed tokens', async () => {
  const { env } = await seed();
  for (const headers of [{}, { authorization: 'Bearer wrong-token-of-similar-length' }, { authorization: SECRETS.ADMIN_TOKEN }, { authorization: 'Bearer ' }]) {
    assert.equal((await members(env, '/api/admin/members', headers)).status, 401, JSON.stringify(headers));
    assert.equal((await lookup(env, '9876543210', headers)).status, 401);
  }
});

test('admin is disabled entirely when the configured token is missing or too short', async () => {
  const { env } = await seed();
  for (const token of [undefined, '', 'short']) {
    const weakEnv = { ...env, ADMIN_TOKEN: token };
    assert.equal((await members(weakEnv, '/api/admin/members', { authorization: `Bearer ${token ?? ''}` })).status, 401);
  }
});

/* ───────────────────────────── active / non-active lists ───────────────────────── */

test('member list splits active and non-active with a reason for each', async () => {
  const { env } = await seed();
  const data = await (await members(env)).json();

  assert.deepEqual(data.counts, { total: 4, active: 1, inactive: 3 });
  const by = Object.fromEntries(data.members.map((m) => [m.name, m]));
  assert.equal(by['Asha Rao'].active, true);
  assert.equal(by['Asha Rao'].reason, null);
  assert.equal(by['Ben Joseph'].reason, 'never_paid');
  assert.equal(by['Cara Dsouza'].reason, 'expired');
  assert.equal(by['Dev Patel'].reason, 'cancelled');
  assert.equal(by['Asha Rao'].phone, '9876543210');
  assert.equal(by['Asha Rao'].access_until, new Date((NOW + MONTH) * 1000).toISOString());
});

test('status filter returns only active or only non-active members', async () => {
  const { env } = await seed();
  const active = await (await members(env, '/api/admin/members?status=active')).json();
  const inactive = await (await members(env, '/api/admin/members?status=inactive')).json();
  assert.deepEqual(active.members.map((m) => m.name), ['Asha Rao']);
  assert.deepEqual(inactive.members.map((m) => m.name).sort(), ['Ben Joseph', 'Cara Dsouza', 'Dev Patel']);
  assert.equal((await members(env, '/api/admin/members?status=bogus')).status, 400);
});

test('time passing moves a member from active to non-active without any event', async () => {
  const { env } = await seed();
  const later = await (await members(env, '/api/admin/members?status=active', TOKEN, NOW + MONTH + 1)).json();
  assert.equal(later.members.length, 0);
});

test('CSV export: header, filtering, and spreadsheet-formula neutralised', async () => {
  const env = makeEnv(); const rz = fakeRazorpay();
  const evil = await enroll(env, handlers, rz, { name: '=HYPERLINK("http://evil","click")', phone: '9876543210' });
  await hook(env, charged(evil.subscription_id, { currentEnd: NOW + MONTH }));
  await enroll(env, handlers, rz, { name: 'Plain, "Quoted" Person', phone: '9123456780' });

  const res = await members(env, '/api/admin/members?format=csv');
  assert.match(res.headers.get('content-type'), /text\/csv/);
  const csv = await res.text();
  const lines = csv.split('\n');
  assert.equal(lines[0], 'name,phone,email,active,reason,subscription_status,access_until,days_left,next_charge,sundays_left_count,months_paid,joined');
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil"",""click"")"`), csv);
  assert.ok(csv.includes('"Plain, ""Quoted"" Person"'), csv);
  assert.ok(!lines.some((l) => l.startsWith('=')));

  const activeOnly = await (await members(env, '/api/admin/members?format=csv&status=active')).text();
  assert.equal(activeOnly.split('\n').length, 2);
});

/* ───────────────────────────────── lookup by phone ─────────────────────────────── */

test('lookup finds a member however the number is typed, with payment history', async () => {
  const { env } = await seed();
  for (const phone of ['9988776655', '+91 99887-76655', '09988776655']) {
    const data = await (await lookup(env, phone)).json();
    assert.equal(data.found, true, phone);
    assert.equal(data.name, 'Cara Dsouza');
    assert.equal(data.active, false);
    assert.equal(data.reason, 'expired');
  }
  const cara = await (await lookup(env, '9988776655')).json();
  assert.deepEqual(cara.payments.map((p) => p.status).sort(), ['captured', 'failed']);
});

test('lookup: active member at the door, unknown number, and bad input', async () => {
  const { env } = await seed();
  const asha = await (await lookup(env, '9876543210')).json();
  assert.equal(asha.active, true);

  assert.deepEqual(await (await lookup(env, '9000000000')).json(), { found: false, active: false });
  assert.equal((await lookup(env, '12345')).status, 400);
  assert.equal((await lookup(env, "98765' OR '1'='1")).status, 400);
});
