// Pure logic: how Razorpay webhook events map onto our subscription state.

const SUBSCRIPTION_EVENT_STATUS = {
  'subscription.authenticated': 'authenticated', // mandate set up, nothing charged yet
  'subscription.activated': 'active',            // first charge succeeded
  'subscription.charged': 'active',              // a monthly charge succeeded
  'subscription.pending': 'past_due',            // a charge failed, Razorpay will retry
  'subscription.halted': 'halted',               // every retry failed, billing stopped
  'subscription.paused': 'paused',
  'subscription.resumed': 'active',
  'subscription.cancelled': 'cancelled',
  'subscription.completed': 'completed',
};

/**
 * Turn a raw webhook payload into a small plan our DB layer can apply,
 * or null when the event is not one we act on (or is unusable).
 */
export function planWebhookEvent(evt) {
  const type = evt?.event;
  if (typeof type !== 'string') return null;
  const createdAt = Number.isFinite(evt.created_at) ? evt.created_at : 0;

  if (type in SUBSCRIPTION_EVENT_STATUS) {
    const sub = evt.payload?.subscription?.entity;
    if (!sub?.id) return null;

    const plan = {
      kind: 'subscription',
      type,
      subscriptionId: sub.id,
      status: SUBSCRIPTION_EVENT_STATUS[type],
      createdAt,
      accessUntil: 0,
      paidCount: Number(sub.paid_count) || 0,
      payment: null,
    };

    if (type === 'subscription.charged') {
      // A charge with no billing-period end cannot grant access; refuse to guess.
      const periodEnd = Number(sub.current_end) || 0;
      if (periodEnd <= 0) return null;
      plan.accessUntil = periodEnd;
      const p = evt.payload?.payment?.entity;
      if (p?.id) {
        plan.payment = {
          id: p.id,
          amount: p.amount ?? null,
          currency: p.currency || 'INR',
          method: p.method || null,
        };
      }
    }
    return plan;
  }

  if (type === 'payment.failed') {
    const p = evt.payload?.payment?.entity;
    if (!p?.id) return null;
    return {
      kind: 'payment_failed',
      type,
      createdAt,
      subscriptionId: p.subscription_id || p.notes?.subscription_id || null,
      payment: {
        id: p.id,
        amount: p.amount ?? null,
        currency: p.currency || 'INR',
        method: p.method || null,
        error: p.error_description || null,
      },
    };
  }

  return null;
}

/** The one rule that decides access: has the paid period not yet ended? */
export function hasAccess(accessUntil, now) {
  return Number(accessUntil) > now;
}

/** Human reason shown to admins for someone who is not currently active. */
export function inactiveReason({ accessUntil, subscriptionStatus }) {
  if (!accessUntil) return subscriptionStatus ? 'never_paid' : 'never_subscribed';
  return subscriptionStatus === 'cancelled' ? 'cancelled' : 'expired';
}
