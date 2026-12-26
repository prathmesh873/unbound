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

-- ───────────────────────── Event tickets (replaces Konfhub) ─────────────────────────

-- One row per run. `slug` is the page address, e.g. "run-rave" → /run.html?e=run-rave
CREATE TABLE IF NOT EXISTS events (
  slug              TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  image_url         TEXT,                          -- https link or a path like /images/events/run.jpg
  location_name     TEXT NOT NULL DEFAULT '',      -- PUBLIC, e.g. "PCMC, Pune"
  location_address  TEXT NOT NULL DEFAULT '',      -- PRIVATE: only in the ticket email / ticket page
  map_url           TEXT,                          -- PRIVATE: Google Maps link, same as above
  starts_at         INTEGER NOT NULL,              -- unix seconds
  price             INTEGER NOT NULL DEFAULT 0,    -- paise: the lowest ticket price (shown as "from")
  ticket_types      TEXT NOT NULL DEFAULT '[]',    -- JSON [{id,name,price}] e.g. Standard 30000, Basic 20000; empty = one type at `price`
  capacity          INTEGER NOT NULL DEFAULT 0,    -- 0 = unlimited
  max_per_order     INTEGER NOT NULL DEFAULT 4,
  status            TEXT NOT NULL DEFAULT 'draft', -- draft | published | unlisted (link only) | closed
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

-- One row per checkout. id is Razorpay's order id (order_xxx), or free_xxx when nothing is payable.
CREATE TABLE IF NOT EXISTS orders (
  id            TEXT PRIMARY KEY,
  event_slug    TEXT NOT NULL REFERENCES events(slug),
  buyer_name    TEXT NOT NULL,
  buyer_email   TEXT NOT NULL,
  buyer_phone   TEXT NOT NULL,
  quantity      INTEGER NOT NULL,
  amount        INTEGER NOT NULL,                  -- paise actually payable
  member_free   INTEGER NOT NULL DEFAULT 0,        -- 1 = one ticket covered by an active ₹599 membership
  items         TEXT NOT NULL DEFAULT '[]',        -- JSON [{id,name,price,qty}] snapshot of what was bought
  claim_token   TEXT,                              -- secret the buyer's browser keeps, to recover tickets if the page reloads mid-payment
  coupon_code   TEXT,                              -- discount coupon used, if any (uppercase)
  coupon_discount INTEGER NOT NULL DEFAULT 0,      -- paise taken off by the coupon
  source        TEXT NOT NULL DEFAULT 'online',    -- online | manual (added by an admin: cash, comp, volunteer)
  tag           TEXT NOT NULL DEFAULT 'general',   -- general | influencer (admin label for sorting attendees)
  note          TEXT,                              -- admin note for manual orders
  status        TEXT NOT NULL DEFAULT 'created',   -- created | paid
  payment_id    TEXT,
  email_status  TEXT NOT NULL DEFAULT 'pending',   -- pending | sending | sent | failed | skipped | none
  email_error   TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  paid_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_orders_event ON orders(event_slug);
CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(buyer_phone);

-- Discount coupons for a run. Made in the admin before the run (e.g. one per influencer),
-- entered by buyers at checkout. value is a percent (1..100) when kind='percent',
-- or paise off when kind='flat'. max_uses 0 = unlimited; used_count rises only on a PAID order.
CREATE TABLE IF NOT EXISTS coupons (
  event_slug  TEXT NOT NULL REFERENCES events(slug),
  code        TEXT NOT NULL,                 -- stored uppercase, e.g. PRIYA20
  kind        TEXT NOT NULL DEFAULT 'percent', -- percent | flat
  value       INTEGER NOT NULL,              -- percent 1..100, or paise off for flat
  max_uses    INTEGER NOT NULL DEFAULT 0,    -- 0 = unlimited
  used_count  INTEGER NOT NULL DEFAULT 0,
  label       TEXT,                          -- optional note, e.g. the influencer's name
  active       INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (event_slug, code)
);

-- One row per person coming. `code` is what the QR contains.
CREATE TABLE IF NOT EXISTS tickets (
  code           TEXT PRIMARY KEY,                 -- UB-XXXXXXXXXXXXXXXX
  order_id       TEXT NOT NULL REFERENCES orders(id),
  seq            INTEGER NOT NULL,                 -- 1..quantity within the order
  event_slug     TEXT NOT NULL,
  holder_name    TEXT NOT NULL,
  type_name      TEXT,                             -- e.g. "Standard" / "Basic"
  void_reason    TEXT,                             -- why an admin cancelled it
  status         TEXT NOT NULL DEFAULT 'valid',    -- valid | used | void
  checked_in_at  INTEGER,
  coffee_at      INTEGER,                           -- when the free coffee was handed over; NULL = not taken yet
  coffee_ok      INTEGER,                           -- 1 = always gets one, 0 = never, NULL = go by the order's tag
  created_at     INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_order_seq ON tickets(order_id, seq);
CREATE INDEX IF NOT EXISTS idx_tickets_event ON tickets(event_slug);

-- What admins did (cancel, manual ticket, check-in override, ...), newest last.
CREATE TABLE IF NOT EXISTS admin_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  action  TEXT NOT NULL,
  target  TEXT,
  detail  TEXT
);

-- Small key/value settings (e.g. the shared secret the daily-summary timer uses).
CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- Request counters for slowing down abuse (per visitor, per time window).
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket      TEXT PRIMARY KEY,
  count       INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
