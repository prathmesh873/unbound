import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePhone, validateMember } from '../functions/_lib/shared/validate.js';
import { timingSafeEqual } from '../functions/_lib/shared/security.js';
import { hmacHex, verifyPaymentSignature, verifyWebhookSignature } from '../functions/_lib/razorpay/signatures.js';
import { planWebhookEvent, hasAccess } from '../functions/_lib/membership/rules.js';

test('phone numbers normalise to a 10-digit Indian mobile', () => {
  for (const input of ['9876543210', '98765 43210', '+91 98765-43210', '919876543210', '09876543210']) {
    assert.equal(normalizePhone(input), '9876543210', input);
  }
});

test('invalid phone numbers are rejected', () => {
  for (const input of ['', null, undefined, '12345', '1234567890', '5876543210', '98765432101234', 'abcdefghij']) {
    assert.equal(normalizePhone(input), null, String(input));
  }
});

test('member validation accepts good input and tidies it', () => {
  const r = validateMember({ name: '  Asha   Rao ', email: ' ASHA@Example.com ', phone: '+91 98765 43210' });
  assert.deepEqual(r, { ok: true, value: { name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210' } });
});

test('member validation strips wrapping junk around a pasted email', () => {
  // Playo pastes often wrap the address in brackets; Resend rejects those.
  assert.equal(validateMember({ name: 'Runner One', email: '(runner1@example.com', phone: '9876543210' }).value.email, 'runner1@example.com');
  assert.equal(validateMember({ name: 'Runner Two', email: '<runner2@example.com>', phone: '9876543210' }).value.email, 'runner2@example.com');
  assert.equal(validateMember({ name: 'Runner Three', email: 'runner3@example.com,', phone: '9876543210' }).value.email, 'runner3@example.com');
});

test('member validation reports every bad field', () => {
  const r = validateMember({ name: 'A', email: 'nope', phone: '123' });
  assert.equal(r.ok, false);
  assert.deepEqual(Object.keys(r.errors).sort(), ['email', 'name', 'phone']);
});

test('member validation rejects non-string and control-character input', () => {
  assert.equal(validateMember({ name: 123, email: {}, phone: [] }).ok, false);
  assert.equal(validateMember({ name: 'Asha\u0000Rao', email: 'a@b.co', phone: '9876543210' }).ok, false);
  assert.equal(validateMember(null).ok, false);
});

test('timingSafeEqual', () => {
  assert.equal(timingSafeEqual('abc', 'abc'), true);
  assert.equal(timingSafeEqual('abc', 'abd'), false);
  assert.equal(timingSafeEqual('abc', 'abcd'), false);
  assert.equal(timingSafeEqual('abc', undefined), false);
});

test('checkout signature: valid, tampered and wrong-secret cases', async () => {
  const secret = 's3cret';
  const signature = await hmacHex(secret, 'pay_1|sub_1');
  const ok = { paymentId: 'pay_1', subscriptionId: 'sub_1', signature };
  assert.equal(await verifyPaymentSignature(secret, ok), true);
  assert.equal(await verifyPaymentSignature(secret, { ...ok, subscriptionId: 'sub_2' }), false);
  assert.equal(await verifyPaymentSignature(secret, { ...ok, paymentId: 'pay_2' }), false);
  assert.equal(await verifyPaymentSignature('other', ok), false);
  assert.equal(await verifyPaymentSignature(secret, { ...ok, signature: '' }), false);
  assert.equal(await verifyPaymentSignature(secret, { ...ok, signature: undefined }), false);
  assert.equal(await verifyPaymentSignature('', ok), false);
});

test('webhook signature: valid, tampered and missing cases', async () => {
  const secret = 'whsec';
  const body = '{"event":"subscription.charged"}';
  const sig = await hmacHex(secret, body);
  assert.equal(await verifyWebhookSignature(secret, body, sig), true);
  assert.equal(await verifyWebhookSignature(secret, body + ' ', sig), false);
  assert.equal(await verifyWebhookSignature('wrong', body, sig), false);
  assert.equal(await verifyWebhookSignature(secret, body, null), false);
  assert.equal(await verifyWebhookSignature(undefined, body, sig), false);
});

test('access is only granted while the paid period has not ended', () => {
  assert.equal(hasAccess(2000, 1999), true);
  assert.equal(hasAccess(2000, 2000), false);
  assert.equal(hasAccess(0, 1), false);
  assert.equal(hasAccess(null, 1), false);
});

test('webhook planning ignores events we do not act on', () => {
  assert.equal(planWebhookEvent({ event: 'payment.captured', payload: {} }), null);
  assert.equal(planWebhookEvent({}), null);
  assert.equal(planWebhookEvent(null), null);
  assert.equal(planWebhookEvent({ event: 'subscription.charged', payload: {} }), null);
});
