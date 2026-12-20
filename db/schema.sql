-- Perkline database schema (PostgreSQL). Safe to run many times.

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT,
  birthday DATE,
  public_code TEXT UNIQUE NOT NULL,
  lang TEXT DEFAULT 'en',
  is_admin BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS login_tokens (
  token TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  next_url TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS businesses (
  id SERIAL PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  address TEXT,
  phone TEXT,
  currency TEXT DEFAULT 'TRY',
  earn_mode TEXT DEFAULT 'product',            -- 'product' (points per product) or 'spend' (points per money spent)
  points_per_currency NUMERIC DEFAULT 1,       -- spend mode: points for each 1 unit of currency
  point_value NUMERIC DEFAULT 0.1,             -- how much money 1 point is worth
  min_redeem_points INTEGER DEFAULT 100,       -- minimum points to convert into a discount
  expiry_days INTEGER DEFAULT 365,             -- 0 = points never expire
  reminder_enabled BOOLEAN DEFAULT TRUE,
  reminder_days_before INTEGER DEFAULT 14,
  reminder_subject TEXT,
  reminder_message TEXT,
  birthday_enabled BOOLEAN DEFAULT FALSE,
  birthday_coupon_kind TEXT DEFAULT 'percent',
  birthday_coupon_value NUMERIC DEFAULT 10,
  birthday_coupon_days INTEGER DEFAULT 14,
  birthday_message TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS memberships (
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'staff',          -- owner | manager | staff
  created_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (business_id, user_id)
);

CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price NUMERIC DEFAULT 0,
  points INTEGER DEFAULT 0,
  active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customers (
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  marketing_opt_in BOOLEAN DEFAULT TRUE,
  visits INTEGER DEFAULT 0,
  total_spent NUMERIC DEFAULT 0,
  joined_at TIMESTAMPTZ DEFAULT NOW(),
  last_visit_at TIMESTAMPTZ,
  last_birthday_year INTEGER,
  PRIMARY KEY (business_id, user_id)
);

CREATE TABLE IF NOT EXISTS sales (
  id SERIAL PRIMARY KEY,
  token TEXT UNIQUE NOT NULL,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  amount NUMERIC DEFAULT 0,
  points INTEGER DEFAULT 0,
  items JSONB DEFAULT '[]',
  status TEXT DEFAULT 'open',                  -- open | claimed | cancelled
  claimed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  claimed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS point_lots (
  id SERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  points INTEGER NOT NULL,
  remaining INTEGER NOT NULL,
  source TEXT DEFAULT 'sale',                  -- sale | cashback | onboarding | manual
  sale_id INTEGER REFERENCES sales(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ,
  reminded BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS redemptions (
  id SERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  staff_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  points INTEGER DEFAULT 0,
  discount NUMERIC DEFAULT 0,
  note TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rewards (
  id SERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  type TEXT NOT NULL,                          -- stamp | cashback | spend_reward | onboarding | fixed_discount
  name TEXT NOT NULL,
  config JSONB DEFAULT '{}',
  active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reward_progress (
  reward_id INTEGER NOT NULL REFERENCES rewards(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  progress NUMERIC DEFAULT 0,
  PRIMARY KEY (reward_id, user_id)
);

CREATE TABLE IF NOT EXISTS coupons (
  id SERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  kind TEXT DEFAULT 'amount',                  -- amount | percent | item
  value NUMERIC DEFAULT 0,
  source TEXT,                                 -- stamp | spend_reward | onboarding | fixed_discount | birthday | holiday | manual
  valid_until TIMESTAMPTZ,
  used_at TIMESTAMPTZ,
  used_by_staff INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS campaigns (
  id SERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind TEXT DEFAULT 'marketing',               -- marketing | holiday
  subject TEXT,
  body TEXT,
  sent_count INTEGER DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_lots_user ON point_lots (business_id, user_id);
CREATE INDEX IF NOT EXISTS idx_sales_business ON sales (business_id, created_at);
CREATE INDEX IF NOT EXISTS idx_coupons_user ON coupons (business_id, user_id);
CREATE INDEX IF NOT EXISTS idx_redemptions_business ON redemptions (business_id, created_at);

-- Store listing & public directory migrations (idempotent)
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS hours TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS map_url TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS website TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_listed BOOLEAN DEFAULT FALSE;

-- Platform settings (e.g. HTTPS email configuration for Render free tier)
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- Security audit log for suspicious activity
CREATE TABLE IF NOT EXISTS security_events (
  id SERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  ip TEXT,
  user_email TEXT,
  path TEXT,
  details TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events (created_at DESC);
