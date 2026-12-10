import test from 'node:test';
import assert from 'node:assert/strict';
import { sundaysBetween, periodStart, trackMembership, coversRun, coverEnd } from '../functions/_lib/membership/tracking.js';

const IST = 19800;
// "13 Dec 2026, 02:00 India time" etc: build instants from India wall-clock time
const ist = (y, m, d, h = 0, mi = 0) => Math.floor(Date.UTC(y, m - 1, d, h, mi) / 1000) - IST;
const DAY = 86400;

test('sundays: December 2026 has Sundays on 6, 13, 20 and 27', () => {
  assert.deepEqual(sundaysBetween(ist(2026, 12, 1), ist(2027, 1, 1)), ['2026-12-06', '2026-12-13', '2026-12-20', '2026-12-27']);
});

test('sundays: a Sunday that is still today counts; one that already ended does not', () => {
  assert.deepEqual(sundaysBetween(ist(2026, 12, 13, 23, 0), ist(2026, 12, 14)), ['2026-12-13']);
  assert.deepEqual(sundaysBetween(ist(2026, 12, 14, 0, 0), ist(2026, 12, 20)), []);
});

test('sundays: India date, not UTC (Sunday 00:30 India time is still Saturday in UTC)', () => {
  const sundayEarly = ist(2026, 12, 13, 0, 30);
  assert.deepEqual(sundaysBetween(sundayEarly, sundayEarly + 60), ['2026-12-13']);
});

test('period start is the same day one calendar month earlier, clamped for short months', () => {
  assert.equal(periodStart(ist(2027, 1, 13)), ist(2026, 12, 13));
  assert.equal(periodStart(ist(2027, 3, 31)), ist(2027, 2, 28));
  assert.equal(periodStart(ist(2027, 1, 1)), ist(2026, 12, 1));
});

const member = (over) => ({ access_until: 0, subscription_status: 'active', paid_count: 1, first_paid: null, ...over });

test('scenario: joins Sunday 13 Dec, paid until 13 Jan: five Sundays (13, 20, 27 Dec, 3, 10 Jan)', () => {
  const joined = ist(2026, 12, 13, 2, 0);
  const t = trackMembership(member({ access_until: ist(2027, 1, 13, 2, 0), first_paid: joined }), joined + 3600);
  assert.deepEqual(t.sundays_left, ['2026-12-13', '2026-12-20', '2026-12-27', '2027-01-03', '2027-01-10']);
  assert.equal(t.sundays_in_period, 5);
  assert.equal(t.days_left, 31);
  assert.equal(t.auto_renews, true);
  assert.equal(t.next_charge, new Date(ist(2027, 1, 13, 2, 0) * 1000).toISOString());
});

test('scenario: joins mid-month (Wed 16 Dec): four Sundays this period (20, 27 Dec, 3, 10 Jan); 17 Jan is next month\'s', () => {
  const joined = ist(2026, 12, 16, 12, 0);
  const t = trackMembership(member({ access_until: ist(2027, 1, 16, 12, 0) }), joined);
  assert.deepEqual(t.sundays_left, ['2026-12-20', '2026-12-27', '2027-01-03', '2027-01-10']);
  assert.equal(t.sundays_in_period, 4);
});

test('scenario: a month with 4 Sundays and one with 5 are both counted honestly (Feb 2027 vs Jan 2027)', () => {
  const feb = trackMembership(member({ access_until: ist(2027, 3, 1) }), ist(2027, 2, 1));
  assert.equal(feb.sundays_in_period, 4);                       // 7, 14, 21, 28 Feb
  const jan = trackMembership(member({ access_until: ist(2027, 2, 1) }), ist(2027, 1, 1));
  assert.equal(jan.sundays_in_period, 5);                       // 3, 10, 17, 24, 31 Jan
});

test('scenario: days left shrinks as time passes; Sundays already gone drop off the list', () => {
  const access = ist(2027, 1, 13, 2, 0);
  const m = member({ access_until: access });
  assert.equal(trackMembership(m, ist(2026, 12, 13, 3)).sundays_left.length, 5);
  const later = trackMembership(m, ist(2026, 12, 28, 9));
  assert.deepEqual(later.sundays_left, ['2027-01-03', '2027-01-10']);
  assert.equal(later.days_left, 16);
});

test('scenario: cancelled member keeps the paid period but does not renew; no grace past the end', () => {
  const access = ist(2027, 1, 13);
  const t = trackMembership(member({ access_until: access, subscription_status: 'cancelled' }), ist(2026, 12, 20, 9));
  assert.equal(t.auto_renews, false);
  assert.equal(t.next_charge, null);
  assert.deepEqual(t.sundays_left, ['2026-12-20', '2026-12-27', '2027-01-03', '2027-01-10']);
  assert.equal(coverEnd(access, 'cancelled'), access);
  assert.equal(coverEnd(access, 'active'), access + 2 * DAY);
});

test('scenario: expired or never-paid member has nothing left', () => {
  const expired = trackMembership(member({ access_until: ist(2026, 12, 1) }), ist(2026, 12, 20));
  assert.deepEqual([expired.days_left, expired.sundays_left, expired.next_charge], [0, [], null]);
  const never = trackMembership(member({ access_until: 0, subscription_status: 'created' }), ist(2026, 12, 20));
  assert.equal(never.days_left, 0);
});

test('scenario: failed renewal (past_due) keeps access to the paid end, with no renewal promised', () => {
  const t = trackMembership(member({ access_until: ist(2027, 1, 13), subscription_status: 'past_due' }), ist(2027, 1, 5));
  assert.equal(t.auto_renews, false);
  assert.equal(t.days_left, 8);
});

test('free-ticket rule: only runs inside the paid period are free; the renewal-day Sunday is covered while renewing', () => {
  const access = ist(2027, 1, 13, 2, 0);
  const now = ist(2027, 1, 5);
  const renewing = { access_until: access, subscription_status: 'active' };
  assert.equal(coversRun(renewing, now, ist(2027, 1, 10, 6, 0)), true);   // Sunday before the billing date
  assert.equal(coversRun(renewing, now, ist(2027, 1, 14, 6, 0)), true);   // day after: inside the 2-day grace
  assert.equal(coversRun(renewing, now, ist(2027, 1, 17, 6, 0)), false);  // next cycle's Sunday: not yet paid
  const cancelled = { access_until: access, subscription_status: 'cancelled' };
  assert.equal(coversRun(cancelled, now, ist(2027, 1, 14, 6, 0)), false); // cancelled: no grace
  assert.equal(coversRun({ access_until: ist(2027, 1, 1), subscription_status: 'active' }, ist(2027, 1, 5), ist(2027, 1, 10)), false); // already expired
});
