import * as ev from './db.js';
import { feePercent } from './fees.js';
import { pricedTypes, earlyActive, earlyRule } from './early.js';

// How a run is shown: publicly (no exact address) and to admins.

const typeView = (t) => ({ id: t.id, name: t.name, price: t.price, price_rupees: t.price / 100 });

const lowestPrice = (types) => Math.min(...types.map((t) => t.price));

export async function publicEvent(env, e, now) {
  const taken = await ev.seatsTaken(env.DB, e.slug, now);
  const remaining = e.capacity > 0 ? Math.max(0, e.capacity - taken) : null;
  const types = pricedTypes(e, now);          // early-bird price before the cutoff, regular after
  const rule = earlyRule(e);
  return {
    slug: e.slug, title: e.title, description: e.description, image_url: e.image_url,
    location_name: e.location_name,            // exact address and map link stay private until purchase
    starts_at: e.starts_at, ticket_types: types.map(typeView),
    price: lowestPrice(types), price_rupees: lowestPrice(types) / 100,
    early_active: earlyActive(e, now), early_until: rule ? rule.until : 0, regular_price_rupees: rule ? rule.regular / 100 : null,
    fee_percent: feePercent(e), max_per_order: e.max_per_order, remaining, sold_out: remaining === 0,
    on_sale: ['published', 'unlisted'].includes(e.status) && now < e.starts_at && remaining !== 0,
  };
}

/** What the admin screens see: the same event, with ticket types spelled out in rupees. */
export const adminView = (e) => ({ ...e, price_rupees: e.price / 100, ticket_types: ev.effectiveTypes(e).map(typeView) });
