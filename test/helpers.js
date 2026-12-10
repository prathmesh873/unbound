import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { hmacHex } from '../functions/_lib/razorpay/signatures.js';

/** A D1 look-alike backed by in-memory SQLite, running the real schema.sql. */
export function createFakeD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));

  const state = { failWhen: null };
  const guard = (sql) => {
    if (state.failWhen && state.failWhen.test(sql)) throw new Error('simulated database outage');
  };

  class Statement {
    constructor(sql) { this.sql = sql; this.params = []; }
    bind(...params) { this.params = params.map((p) => (p === undefined ? null : p)); return this; }
    async first() { guard(this.sql); const r = sqlite.prepare(this.sql).get(...this.params); return r ? { ...r } : null; }
    async all() { guard(this.sql); return { results: sqlite.prepare(this.sql).all(...this.params).map((r) => ({ ...r })) }; }
    async run() {
      guard(this.sql);
      const r = sqlite.prepare(this.sql).run(...this.params);
      return { success: true, meta: { changes: Number(r.changes) } };
    }
  }

  return {
    prepare: (sql) => new Statement(sql),
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
    // test-only conveniences
    raw: sqlite,
    failWhen(regex) { state.failWhen = regex; },
    heal() { state.failWhen = null; },
  };
}

export const SECRETS = {
  RAZORPAY_KEY_ID: 'rzp_test_key',
  RAZORPAY_KEY_SECRET: 'test_key_secret_123',
  RAZORPAY_PLAN_ID: 'plan_test_599',
  RAZORPAY_WEBHOOK_SECRET: 'test_webhook_secret_456',
  ADMIN_TOKEN: 'admin-token-at-least-16-chars',
};

export const NOW = 1_800_000_000;          // fixed "current time" for deterministic tests
export const DAY = 86_400;
export const MONTH = 30 * DAY;

export function makeEnv(overrides = {}) {
  return { DB: createFakeD1(), ...SECRETS, ...overrides };
}

export function jsonRequest(url, body, headers = {}) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** Stand-in for Razorpay's API. `subscriptionState` is what GET /subscriptions/:id returns. */
export function fakeRazorpay({ createFails = false, getFails = false, subscriptionState = {} } = {}) {
  const calls = [];
  let counter = 0;
  const fn = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, body: init.body ? JSON.parse(init.body) : null, auth: init.headers?.Authorization });
    const reply = (status, data) => new Response(JSON.stringify(data), { status });
    if (method === 'POST' && url.endsWith('/subscriptions')) {
      if (createFails) return reply(500, { error: { description: 'Razorpay is down' } });
      counter += 1;
      return reply(200, { id: `sub_TEST${String(counter).padStart(6, '0')}`, status: 'created' });
    }
    if (method === 'GET' && /\/subscriptions\/sub_/.test(url)) {
      if (getFails) return reply(500, { error: { description: 'Razorpay is down' } });
      return reply(200, { id: url.split('/').pop(), status: 'created', paid_count: 0, current_end: null, ...subscriptionState });
    }
    return reply(404, { error: { description: 'not found' } });
  };
  fn.calls = calls;
  return fn;
}

export async function signedCheckout(subscriptionId, paymentId = 'pay_TEST1', secret = SECRETS.RAZORPAY_KEY_SECRET) {
  return {
    razorpay_payment_id: paymentId,
    razorpay_subscription_id: subscriptionId,
    razorpay_signature: await hmacHex(secret, `${paymentId}|${subscriptionId}`),
  };
}

let eventCounter = 0;
/** Build a correctly signed webhook request the way Razorpay would send it. */
export async function webhookRequest(event, { eventId, secret = SECRETS.RAZORPAY_WEBHOOK_SECRET, signature, rawBody } = {}) {
  const raw = rawBody ?? JSON.stringify(event);
  const headers = {
    'content-type': 'application/json',
    'x-razorpay-signature': signature ?? (await hmacHex(secret, raw)),
  };
  if (eventId !== null) headers['x-razorpay-event-id'] = eventId ?? `evt_${++eventCounter}`;
  return new Request('https://example.com/api/webhook', { method: 'POST', headers, body: raw });
}

export const subscriptionEvent = (event, subscriptionId, { createdAt = NOW, currentEnd, paidCount = 1, payment } = {}) => ({
  event,
  created_at: createdAt,
  payload: {
    subscription: { entity: { id: subscriptionId, status: 'active', paid_count: paidCount, current_end: currentEnd } },
    ...(payment ? { payment: { entity: payment } } : {}),
  },
});

export const charged = (subscriptionId, { paymentId = 'pay_C1', currentEnd = NOW + MONTH, createdAt = NOW, paidCount = 1 } = {}) =>
  subscriptionEvent('subscription.charged', subscriptionId, {
    createdAt, currentEnd, paidCount,
    payment: { id: paymentId, amount: 59900, currency: 'INR', method: 'upi' },
  });

export const paymentFailed = (subscriptionId, { paymentId = 'pay_F1', createdAt = NOW } = {}) => ({
  event: 'payment.failed',
  created_at: createdAt,
  payload: { payment: { entity: { id: paymentId, amount: 59900, currency: 'INR', method: 'upi', subscription_id: subscriptionId, error_description: 'Insufficient balance' } } },
});

/** Register a member through the real /api/subscribe handler and return their ids. */
export async function enroll(env, handlers, fetchFn, { name = 'Asha Rao', email = 'asha@example.com', phone = '9876543210', now = NOW } = {}) {
  const res = await handlers.handleSubscribe({
    request: jsonRequest('https://example.com/api/subscribe', { name, email, phone }),
    env, fetchFn, now,
  });
  const data = await res.json();
  return { status: res.status, ...data };
}
