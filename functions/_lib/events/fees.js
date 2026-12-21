// Convenience fee added on top of what a buyer pays for some runs.
// Kept in code (no database column) so turning it on for a run is one line here.

/** Runs that charge a convenience fee, by slug, as a percent of the amount after discounts. */
export const FEE_PERCENT = {
  'the-final-rave': 2,
};

export const feePercent = (event) => FEE_PERCENT[event?.slug] || 0;

/** Paise of fee on a payable amount (also paise), rounded to the nearest paisa. Zero on a free order. */
export function convenienceFee(event, payable) {
  const pct = feePercent(event);
  if (!pct || !(payable > 0)) return 0;
  return Math.round((payable * pct) / 100);
}
