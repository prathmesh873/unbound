// Calls to Razorpay's API (creating orders and subscriptions, asking what happened to a payment).

const API = 'https://api.razorpay.com/v1';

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
