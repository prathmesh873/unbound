import { effectiveTypes } from './db.js';

// Early-bird pricing for some runs: a cheaper price until a cutoff, then the regular price.
// Kept in code (like fees.js) so flipping it on for a run is one line here, no database column.

export const EARLY_BIRD = {
  // The Final Rave: ₹250 (stored on the event) all the way to the run on Sun 27 Dec 2026, 7 AM IST.
  // Sales close when the run starts, so ₹250 is simply the price for the rest of the sale window.
  'the-final-rave': { until: Math.floor(Date.parse('2026-12-27T07:00:00+05:30') / 1000), regular: 35000 },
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
