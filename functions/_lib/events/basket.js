import { pricedTypes } from './early.js';

// Turning "what they want" into priced items.

/**
 * Turn "what they want" into priced items, cheapest first (ticket #1 is the one a member gets free).
 * Accepts {items:[{id, quantity}]} or a plain {quantity} of the first type. Prices reflect `now`
 * (early-bird price before a run's cutoff, regular price after).
 */
export function buildBasket(e, body, max, now = Math.floor(Date.now() / 1000)) {
  const types = pricedTypes(e, now);
  const byId = new Map(types.map((t) => [t.id, t]));
  const wanted = Array.isArray(body.items) ? body.items : [{ id: types[0].id, quantity: body.quantity ?? 1 }];
  const picked = new Map();
  for (const it of wanted) {
    const type = byId.get(String(it?.id));
    const qty = Number(it?.quantity ?? 0);
    if (!type || !Number.isInteger(qty) || qty < 0) return { error: 'Please choose your tickets again.', field: 'Invalid selection' };
    if (qty > 0) picked.set(type.id, (picked.get(type.id) || 0) + qty);
  }
  const items = [...picked].map(([id, qty]) => ({ id, name: byId.get(id).name, price: byId.get(id).price, qty }))
    .sort((x, y) => x.price - y.price);
  const quantity = items.reduce((n, i) => n + i.qty, 0);
  if (quantity < 1 || quantity > max) return { error: `You can book 1 to ${max} tickets at a time.`, field: `Choose 1 to ${max}` };
  return { items, quantity };
}
