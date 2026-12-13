// Discount coupons for a run: normalising codes, validating admin input, and the discount math.
// Pure functions only — no database — so they are easy to test and impossible to get subtly wrong.

const CODE = /^[A-Z0-9][A-Z0-9-]{1,23}$/; // 2–24 chars: a letter/number, then letters, numbers or dashes

/** Codes are case-insensitive: "priya20" and "PRIYA20" are the same coupon. */
export function normalizeCode(raw) {
  return String(raw ?? '').trim().toUpperCase();
}

/**
 * Paise this coupon takes off a subtotal (also in paise). Never more than the subtotal,
 * never negative — so a coupon can make an order free but never owe the buyer money.
 */
export function couponDiscount(coupon, subtotal) {
  if (!coupon || !(subtotal > 0)) return 0;
  const value = Number(coupon.value) || 0;
  const off = coupon.kind === 'flat' ? value : Math.floor((subtotal * value) / 100);
  return Math.max(0, Math.min(off, subtotal));
}

/** A coupon can still be used if it is switched on and under its usage cap (0 = unlimited). */
export function couponUsable(coupon) {
  return !!coupon && !!coupon.active && (coupon.max_uses === 0 || coupon.used_count < coupon.max_uses);
}

/**
 * Validate the coupon rows an admin typed for a run.
 *  - `undefined` input means "the caller didn't send coupons" → leave them unchanged (value: null).
 *  - an array (even empty) replaces the run's coupons.
 * Admin types `value` as a percent (1–100) or, for a flat coupon, as rupees; we store paise.
 */
export function validateCoupons(input) {
  if (input === undefined) return { ok: true, value: null };
  if (!Array.isArray(input)) return { ok: false, error: 'Coupons must be a list' };
  if (input.length > 50) return { ok: false, error: 'Up to 50 coupons per run' };

  const seen = new Set();
  const value = [];
  for (const c of input) {
    const code = normalizeCode(c?.code);
    if (!CODE.test(code)) return { ok: false, error: `Coupon "${String(c?.code ?? '').slice(0, 24)}": use 2–24 letters, numbers or dashes` };
    if (seen.has(code)) return { ok: false, error: `Coupon ${code} is listed twice` };
    seen.add(code);

    const kind = c?.kind === 'flat' ? 'flat' : 'percent';
    let stored;
    if (kind === 'percent') {
      const pct = Number(c?.value);
      if (!Number.isInteger(pct) || pct < 1 || pct > 100) return { ok: false, error: `Coupon ${code}: percent off must be a whole number 1–100` };
      stored = pct;
    } else {
      const rupees = Number(c?.value);
      if (!Number.isFinite(rupees) || rupees < 1 || rupees > 50000) return { ok: false, error: `Coupon ${code}: amount off must be ₹1–50000` };
      stored = Math.round(rupees * 100);
    }

    const max = c?.max_uses === undefined || c?.max_uses === null || c?.max_uses === '' ? 0 : Number(c?.max_uses);
    if (!Number.isInteger(max) || max < 0 || max > 100000) return { ok: false, error: `Coupon ${code}: max uses must be a whole number 0–100000` };

    const label = String(c?.label ?? '').trim().slice(0, 40);
    const active = c?.active === false ? 0 : 1;
    value.push({ code, kind, value: stored, max_uses: max, label: label || null, active });
  }
  return { ok: true, value };
}

/** Shape a stored coupon for the admin form: flat value shown back in rupees, percent as-is. */
export const adminCouponView = (c) => ({
  code: c.code,
  kind: c.kind,
  value: c.kind === 'flat' ? c.value / 100 : c.value,
  max_uses: c.max_uses,
  used_count: c.used_count,
  label: c.label,
  active: !!c.active,
});
