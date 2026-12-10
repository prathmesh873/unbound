// Pure maths for "how long does this member have left, and which Sundays are theirs?".
// A member pays on a calendar day each month (13 Dec, then 13 Jan, ...). Months have 4 or 5 Sundays, so we
// count the real Sundays inside the paid period, in India time.

const DAY = 86400;
const IST = 19800;               // India is UTC+5:30, no daylight saving
const GRACE = 2 * DAY;           // a renewing member is covered for the 2 days around the billing date

/** The moment a member's cover really ends: renewing members get a small grace so the renewal-day Sunday is theirs. */
export function coverEnd(accessUntil, subscriptionStatus) {
  const end = Number(accessUntil) || 0;
  return end && subscriptionStatus === 'active' ? end + GRACE : end;
}

/** Is a run starting at `startsAt` covered by this member's paid period (and are they a member right now)? */
export function coversRun({ access_until: accessUntil, subscription_status: status }, now, startsAt) {
  return Number(accessUntil) > now && coverEnd(accessUntil, status) > startsAt;
}

const dateKey = (dayIndex) => new Date(dayIndex * DAY * 1000).toISOString().slice(0, 10);

/** Every Sunday (India date, YYYY-MM-DD) that overlaps [fromSec, toSec). A Sunday that is still today counts. */
export function sundaysBetween(fromSec, toSec) {
  const out = [];
  for (let d = Math.floor((fromSec + IST) / DAY); ; d++) {
    const dayStart = d * DAY - IST;
    if (dayStart >= toSec) break;
    if ((d + 4) % 7 === 0 && dayStart + DAY > fromSec) out.push(dateKey(d));
  }
  return out;
}

/** The start of the paid month: the same time one calendar month earlier (clamped for short months). */
export function periodStart(accessUntil) {
  const t = new Date((accessUntil + IST) * 1000);
  const y = t.getUTCFullYear(), m = t.getUTCMonth() - 1;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const prev = Date.UTC(y, m, Math.min(t.getUTCDate(), last), t.getUTCHours(), t.getUTCMinutes(), t.getUTCSeconds());
  return Math.floor(prev / 1000) - IST;
}

/** Everything the admin wants to know about one member, as of `now`. */
export function trackMembership(row, now) {
  const accessUntil = Number(row.access_until) || 0;
  const active = accessUntil > now;
  const renews = active && row.subscription_status === 'active';
  const out = {
    days_left: active ? Math.ceil((accessUntil - now) / DAY) : 0,
    auto_renews: renews,
    next_charge: renews ? new Date(accessUntil * 1000).toISOString() : null,
    months_paid: Number(row.paid_count) || 0,
    first_paid: row.first_paid ? new Date(row.first_paid * 1000).toISOString() : null,
    period_start: null, sundays_in_period: 0, sundays_left: [],
  };
  if (!active) return out;
  // Counting uses the exact paid period; the 2-day grace only protects booking a run (see coversRun).
  const start = periodStart(accessUntil), end = accessUntil;
  out.period_start = new Date(start * 1000).toISOString();
  out.sundays_in_period = sundaysBetween(start, end).length;
  out.sundays_left = sundaysBetween(Math.max(now, start), end);
  return out;
}
