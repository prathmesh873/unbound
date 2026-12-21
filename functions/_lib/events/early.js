import { effectiveTypes } from './db.js';

// Early-bird pricing for some runs: a cheaper price until a cutoff, then the regular price.
// Kept in code (like fees.js) so flipping it on for a run is one line here, no database column.

export const EARLY_BIRD = {
  // The Final Rave: ₹250 (stored on the event) until Wed 23 Dec 2026, 11:59 PM IST, then ₹350.
  'the-final-rave': { until: Math.floor(Date.parse('2026-12-23T23:59:59+05:30') / 1000), regular: 35000 },
};

export const earlyRule = (event) => EARLY_BIRD[event?.slug] || null;
export const earlyActive = (event, now) => { const r = EARLY_BIRD[event?.slug]; return !!r && now < r.until; };

/** Ticket types priced for `now`: the stored (early-bird) price before the cutoff, the regular price after it. */
export function pricedTypes(event, now) {
  const types = effectiveTypes(event);
  const rule = EARLY_BIRD[event?.slug];
  if (!rule || now < rule.until) return types;
  return types.map((t) => ({ ...t, price: rule.regular }));
}
