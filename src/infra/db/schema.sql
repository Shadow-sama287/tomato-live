-- Tomato Live PostgreSQL Schema
-- Mirrors SQLite schema with row-level locking semantics (SELECT ... FOR UPDATE)
-- and database-enforced dispatch safety invariants.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  password_hash TEXT NOT NULL,
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity >= 0),
  active_orders INTEGER NOT NULL DEFAULT 0 CHECK (active_orders >= 0 AND active_orders <= capacity),
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES users(id),
  restaurant_id TEXT NOT NULL REFERENCES users(id),
  rider_id TEXT REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'PAID', 'FAILED')),
  total DOUBLE PRECISION NOT NULL CHECK (total >= 0),
  items_json TEXT NOT NULL,
  pickup_lat DOUBLE PRECISION NOT NULL,
  pickup_lng DOUBLE PRECISION NOT NULL,
  dropoff_lat DOUBLE PRECISION NOT NULL,
  dropoff_lng DOUBLE PRECISION NOT NULL,
  eta_seconds INTEGER,
  surge_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  batched INTEGER NOT NULL DEFAULT 0,
  batch_group_id TEXT,
  idempotency_key TEXT UNIQUE,
  idempotency_hash TEXT,
  paid_at BIGINT,
  accepted_at BIGINT,
  ready_at BIGINT,
  assigned_at BIGINT,
  picked_up_at BIGINT,
  delivered_at BIGINT,
  cancelled_at BIGINT,
  cancel_reason TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_rider_id ON orders(rider_id);
CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant_id ON orders(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);

CREATE TABLE IF NOT EXISTS order_events (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id TEXT,
  actor_role TEXT NOT NULL,
  note TEXT,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON order_events(order_id, created_at ASC);

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'SUPERSEDED')),
  attempt_number INTEGER NOT NULL DEFAULT 1,
  distance_km DOUBLE PRECISION NOT NULL DEFAULT 0,
  batched INTEGER NOT NULL DEFAULT 0,
  surge_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  expires_at BIGINT NOT NULL,
  responded_at BIGINT,
  created_at BIGINT NOT NULL
);

-- Critical invariant: at most one ACCEPTED offer per order
CREATE UNIQUE INDEX IF NOT EXISTS uq_dispatch_offers_one_accepted
  ON dispatch_offers(order_id) WHERE status = 'ACCEPTED';

-- Critical invariant: at most one active PENDING offer per order
CREATE UNIQUE INDEX IF NOT EXISTS uq_dispatch_offers_one_pending
  ON dispatch_offers(order_id) WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_dispatch_offers_rider_status
  ON dispatch_offers(rider_id, status);
CREATE INDEX IF NOT EXISTS idx_dispatch_offers_pending_expiry
  ON dispatch_offers(expires_at) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS processed_webhooks (
  event_id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES orders(id),
  event_type TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  processed_at BIGINT NOT NULL
);
