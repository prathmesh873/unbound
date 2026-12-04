-- UNBOUND membership database (Cloudflare D1 / SQLite)
-- Apply with:  npx wrangler d1 execute unbound-members --remote --file=schema.sql
-- Safe to run more than once.

-- One row per person, identified by their 10-digit Indian mobile number.
CREATE TABLE IF NOT EXISTS members (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  phone       TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  email       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- One row per Razorpay subscription. A member can have several over time
-- (cancelled, then re-joined). Access is decided ONLY by access_until:
-- a member is active while any of their subscriptions has access_until > now.
CREATE TABLE IF NOT EXISTS subscriptions (
  id             TEXT PRIMARY KEY,              -- Razorpay subscription id (sub_xxx)
  member_id      INTEGER NOT NULL REFERENCES members(id),
  status         TEXT NOT NULL DEFAULT 'created',
                 -- created | authenticated | active | past_due | halted
                 -- | paused | cancelled | completed
  access_until   INTEGER NOT NULL DEFAULT 0,    -- unix seconds, end of the last paid cycle
  paid_count     INTEGER NOT NULL DEFAULT 0,
  last_event_at  INTEGER NOT NULL DEFAULT 0,    -- newest webhook applied (guards out-of-order events)
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_member ON subscriptions(member_id);

-- Every charge attempt we hear about, successful or failed.
CREATE TABLE IF NOT EXISTS payments (
  payment_id       TEXT PRIMARY KEY,            -- Razorpay payment id (pay_xxx)
  subscription_id  TEXT NOT NULL,
  member_id        INTEGER NOT NULL,
  amount           INTEGER,                     -- paise
  currency         TEXT NOT NULL DEFAULT 'INR',
  status           TEXT NOT NULL,               -- captured | failed
  method           TEXT,
  error            TEXT,
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_member ON payments(member_id);

-- Webhook event ids we have already processed (Razorpay retries deliveries).
CREATE TABLE IF NOT EXISTS webhook_events (
  event_id     TEXT PRIMARY KEY,
  event        TEXT NOT NULL,
  received_at  INTEGER NOT NULL
);
