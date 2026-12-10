import { timingSafeEqual } from '../shared/security.js';

// Proving that a payment confirmation really came from Razorpay.

const encoder = new TextEncoder();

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
