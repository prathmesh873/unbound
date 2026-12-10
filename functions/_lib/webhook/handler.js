import { json } from '../shared/http.js';
import { nowSeconds, cleanEnv } from '../shared/util.js';
import * as rzpSig from '../razorpay/signatures.js';
import * as db from '../membership/db.js';
import { planWebhookEvent } from '../membership/rules.js';
import { fulfillOrder } from '../events/tickets.js';
import { sendWelcomeEmail } from '../email/messages.js';
import { notifyOwner, instantAlertsOn, membershipAlert, ownerAddress } from '../email/owner.js';

// Razorpay tells us about payments here: ticket payments and every membership event.

export async function handleWebhook({ request, env, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  if (!env.RAZORPAY_WEBHOOK_SECRET || !env.DB) return json({ error: 'Webhook not configured' }, 503);

  if (Number(request.headers.get('content-length') || 0) > 1_000_000) return json({ error: 'Payload too large' }, 413);
  const raw = await request.text(); // must be the exact bytes Razorpay signed
  if (raw.length > 1_000_000) return json({ error: 'Payload too large' }, 413);
  const valid = await rzpSig.verifyWebhookSignature(
    env.RAZORPAY_WEBHOOK_SECRET, raw, request.headers.get('x-razorpay-signature'),
  );
  if (!valid) return json({ error: 'Invalid signature' }, 401);

  let evt;
  try { evt = JSON.parse(raw); } catch { return json({ error: 'Invalid JSON' }, 400); }

  const eventId = request.headers.get('x-razorpay-event-id');

  try {
    if (eventId && (await db.eventSeen(env.DB, eventId))) return json({ ok: true, duplicate: true });

    // One-time ticket payments: issue the tickets even if the buyer closed their browser after paying.
    if (evt?.event === 'order.paid') {
      const orderId = evt.payload?.order?.entity?.id;
      const paymentId = evt.payload?.payment?.entity?.id;
      let result = 'ignored';
      if (orderId && paymentId) {
        const done = await fulfillOrder({ env, orderId, paymentId, now, fetchFn });
        result = done.found ? 'order_fulfilled' : 'unknown_order';
      }
      if (eventId) await db.recordEvent(env.DB, eventId, 'order.paid', now);
      return json({ ok: true, result });
    }

    const plan = planWebhookEvent(evt);
    let result = 'ignored';

    if (plan?.kind === 'subscription') {
      const sub = await db.getSubscription(env.DB, plan.subscriptionId);
      if (sub) {
        await db.applyWebhookPlan(env.DB, plan, sub.member_id, now);
        result = 'applied';
        if (plan.type === 'subscription.charged' && plan.paidCount === 1) {
          try {
            const who = await db.memberForSubscription(env.DB, plan.subscriptionId);
            if (who?.email) await sendWelcomeEmail(env, fetchFn, { name: who.name, email: who.email });
          } catch (err) { console.error('welcome email failed:', err.message); }
        }
        if (instantAlertsOn(env) && ownerAddress(env)) {
          try {
            const alert = membershipAlert(plan, await db.memberForSubscription(env.DB, plan.subscriptionId));
            if (alert) await notifyOwner(env, fetchFn, alert);
          } catch (err) { console.error('owner alert failed:', err.message); }
        }
      } else {
        console.error('webhook for unknown subscription', plan.subscriptionId);
        result = 'unknown_subscription';
      }
    } else if (plan?.kind === 'payment_failed') {
      const sub = plan.subscriptionId ? await db.getSubscription(env.DB, plan.subscriptionId) : null;
      if (sub) {
        await db.recordFailedPayment(env.DB, plan, sub.member_id, now);
        result = 'failed_payment_recorded';
      } else {
        result = 'unknown_subscription';
      }
    }

    if (eventId) await db.recordEvent(env.DB, eventId, String(evt?.event ?? 'unknown'), now);
    return json({ ok: true, result });
  } catch (err) {
    // A 5xx makes Razorpay retry later, which is what we want for a database hiccup.
    console.error('webhook processing failed:', err.message);
    return json({ error: 'Processing failed' }, 500);
  }
}
