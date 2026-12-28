-- 5thSave follow-up schema (cart, orders, invites, catalog)
-- Safe to run multiple times (IF NOT EXISTS throughout).

-- 0. Product catalog (referenced by cart_items / order_items)
CREATE TABLE IF NOT EXISTS products (
    id SERIAL PRIMARY KEY,
    name VARCHAR(100) NOT NULL UNIQUE,
    price DECIMAL(12, 2) NOT NULL CHECK (price >= 0),
    category VARCHAR(50)
);

-- Seed catalog (only inserts missing names)
INSERT INTO products (name, price, category) VALUES
    ('Burger', 150, 'Food'),
    ('Pizza', 300, 'Food'),
    ('Biryani', 249, 'Food'),
    ('Dosa', 129, 'Food'),
    ('Filter Coffee', 99, 'Food'),
    ('T-Shirt', 500, 'Clothes'),
    ('Jeans', 1200, 'Clothes'),
    ('Kurta', 899, 'Clothes'),
    ('Hoodie', 1299, 'Clothes'),
    ('Shirt', 799, 'Clothes'),
    ('Earbuds', 1500, 'Electronics'),
    ('Powerbank', 2000, 'Electronics'),
    ('Keyboard', 2499, 'Electronics'),
    ('Mouse', 799, 'Electronics'),
    ('Speaker', 2999, 'Electronics'),
    ('Cap', 499, 'Accessories'),
    ('Sunglasses', 999, 'Accessories'),
    ('Backpack', 1499, 'Accessories'),
    ('Wallet', 699, 'Accessories'),
    ('Belt', 449, 'Accessories'),
    ('Watch', 2999, 'Accessories')
ON CONFLICT DO NOTHING;

-- 1. Cart Table (one row per user+product; upsert on conflict)
CREATE TABLE IF NOT EXISTS cart_items (
    id SERIAL PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    product_id INTEGER REFERENCES products(id),
    quantity INTEGER DEFAULT 1 CHECK (quantity > 0),
    added_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, product_id)
);

-- 2. Orders/Receipts Table
CREATE TABLE IF NOT EXISTS orders (
    id SERIAL PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    goal_id INTEGER REFERENCES savings_goals(id) ON DELETE CASCADE,
    total_amount DECIMAL(12, 2) NOT NULL,
    order_date TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 3. Order Items Table
CREATE TABLE IF NOT EXISTS order_items (
    id SERIAL PRIMARY KEY,
    order_id INTEGER REFERENCES orders(id) ON DELETE CASCADE,
    product_id INTEGER REFERENCES products(id),
    price_at_purchase DECIMAL(12, 2) NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0)
);

-- 4. Circle invite tokens (multi-use until expiry)
CREATE TABLE IF NOT EXISTS invites (
    id SERIAL PRIMARY KEY,
    circle_id INTEGER REFERENCES peer_circles(id) ON DELETE CASCADE,
    token VARCHAR(64) UNIQUE NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL
);
-- Who shared the link (shown on the join landing card)
ALTER TABLE invites ADD COLUMN IF NOT EXISTS invited_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

-- 5. Circle creator (who may delete the circle)
ALTER TABLE peer_circles ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
-- Legacy circles: earliest-joined member becomes creator
UPDATE peer_circles pc SET created_by = sub.uid FROM (
  SELECT DISTINCT ON (circle_id) circle_id, user_id AS uid
  FROM circle_members ORDER BY circle_id, joined_at
) sub WHERE sub.circle_id = pc.id AND pc.created_by IS NULL;

-- 6. One reward row per (user, goal, checkpoint).
-- Makes reward granting idempotent under concurrent completion requests.
-- Remove any pre-existing duplicates (keep the earliest row) before adding
-- the unique index, then create it if missing.
DELETE FROM rewards a
USING rewards b
WHERE a.id > b.id
  AND a.user_id = b.user_id
  AND a.goal_id = b.goal_id
  AND a.checkpoint_percentage = b.checkpoint_percentage;

CREATE UNIQUE INDEX IF NOT EXISTS rewards_user_goal_checkpoint_uidx
    ON rewards (user_id, goal_id, checkpoint_percentage);

-- 7. Data integrity constraints that were previously only enforced in route
-- code. NOT VALID adds them without failing on any legacy bad rows, while still
-- enforcing them for every new insert/update.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'savings_goals'::regclass
      AND conname = 'savings_goals_amount_limit_positive'
  ) THEN
    ALTER TABLE savings_goals
      ADD CONSTRAINT savings_goals_amount_limit_positive
      CHECK (amount_limit > 0) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'savings_goals'::regclass
      AND conname = 'savings_goals_dates_valid'
  ) THEN
    ALTER TABLE savings_goals
      ADD CONSTRAINT savings_goals_dates_valid
      CHECK (end_date > start_date) NOT VALID;
  END IF;

  -- Case-insensitive unique username so a new account cannot spoof an
  -- existing leaderboard name by changing letter case.
  IF NOT EXISTS (
    SELECT 1 FROM users GROUP BY LOWER(username) HAVING COUNT(*) > 1
  ) THEN
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_uidx ON users (LOWER(username))';
  END IF;

  -- Case-insensitive unique email (the backend normalizes emails to lowercase).
  -- Skip on legacy databases that already contain case-duplicate accounts so
  -- db:init never fails or deletes user data; new databases always get it.
  IF NOT EXISTS (
    SELECT 1 FROM users GROUP BY LOWER(email) HAVING COUNT(*) > 1
  ) THEN
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_uidx ON users (LOWER(email))';
  END IF;
END $$;
