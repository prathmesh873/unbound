import { timingSafeEqual } from './util.js';

const encoder = new TextEncoder();
const API = 'https://api.razorpay.com/v1';

export async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Checkout success signature: HMAC_SHA256(payment_id + "|" + subscription_id, key_secret). */
export async function verifyPaymentSignature(keySecret, { paymentId, subscriptionId, signature }) {
  if (!keySecret) return false;
  if (![paymentId, subscriptionId, signature].every((v) => typeof v === 'string' && v)) return false;
  const expected = await hmacHex(keySecret, `${paymentId}|${subscriptionId}`);
  return timingSafeEqual(expected, signature);
}

/** One-time order checkout signature: HMAC_SHA256(order_id + "|" + payment_id, key_secret). */
export async function verifyOrderSignature(keySecret, { orderId, paymentId, signature }) {
  if (!keySecret) return false;
  if (![orderId, paymentId, signature].every((v) => typeof v === 'string' && v)) return false;
  const expected = await hmacHex(keySecret, `${orderId}|${paymentId}`);
  return timingSafeEqual(expected, signature);
}

/** Webhook signature: HMAC_SHA256(raw request body, webhook_secret). */
export async function verifyWebhookSignature(webhookSecret, rawBody, signature) {
  if (!webhookSecret || typeof signature !== 'string' || !signature) return false;
  const expected = await hmacHex(webhookSecret, rawBody);
  return timingSafeEqual(expected, signature);
}

async function call(env, fetchFn, method, path, body) {
  const res = await fetchFn(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`)}`,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.description || `Razorpay request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export function createSubscription(env, fetchFn, notes) {
  return call(env, fetchFn, 'POST', '/subscriptions', {
    plan_id: env.RAZORPAY_PLAN_ID,
    total_count: Number(env.SUBSCRIPTION_TOTAL_COUNT) || 120,
    quantity: 1,
    customer_notify: 1,
    notes,
  });
}

export function fetchSubscription(env, fetchFn, id) {
  return call(env, fetchFn, 'GET', `/subscriptions/${encodeURIComponent(id)}`);
}

export function createOrder(env, fetchFn, { amount, receipt, notes }) {
  return call(env, fetchFn, 'POST', '/orders', { amount, currency: 'INR', receipt, notes });
}

/** What Razorpay itself says about an order's payments (used to rescue "paid but no ticket"). */
export function fetchOrderPayments(env, fetchFn, orderId) {
  return call(env, fetchFn, 'GET', `/orders/${encodeURIComponent(orderId)}/payments`);
}
