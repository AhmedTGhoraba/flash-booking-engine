-- Core schema for the booking engine.
-- Correctness is enforced here first; Redis and application code are optimisations on top.

CREATE TYPE seat_status  AS ENUM ('AVAILABLE', 'HELD', 'SOLD');
CREATE TYPE hold_status  AS ENUM ('ACTIVE', 'CONVERTED', 'EXPIRED', 'RELEASED');
CREATE TYPE order_status AS ENUM ('PENDING_PAYMENT', 'CONFIRMED', 'FAILED');

CREATE TABLE events (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  starts_at  timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE holds (
  id         uuid PRIMARY KEY,
  event_id   uuid NOT NULL REFERENCES events (id),
  user_id    text NOT NULL,
  status     hold_status NOT NULL DEFAULT 'ACTIVE',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- The expiry sweeper only scans ACTIVE holds by expiry time. A partial index
-- stays small no matter how many historical holds accumulate.
CREATE INDEX holds_active_expires_at_idx ON holds (expires_at) WHERE status = 'ACTIVE';

CREATE TABLE seats (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id    uuid NOT NULL REFERENCES events (id),
  label       text NOT NULL,
  price_cents integer NOT NULL CHECK (price_cents >= 0),
  status      seat_status NOT NULL DEFAULT 'AVAILABLE',
  hold_id     uuid REFERENCES holds (id),
  version     integer NOT NULL DEFAULT 0,
  CONSTRAINT seats_event_label_uniq UNIQUE (event_id, label),
  -- A seat is owned by a hold if and only if it is not available.
  CONSTRAINT seats_hold_matches_status CHECK ((status = 'AVAILABLE') = (hold_id IS NULL))
);
-- Serves availability counts (GROUP BY status) and keyset pagination
-- (WHERE event_id = ? AND status = ? AND id > ? ORDER BY id) from one index.
CREATE INDEX seats_event_status_id_idx ON seats (event_id, status, id);
CREATE INDEX seats_hold_id_idx ON seats (hold_id) WHERE hold_id IS NOT NULL;

CREATE TABLE orders (
  id             uuid PRIMARY KEY,
  -- UNIQUE: a hold can be checked out at most once, enforced by the database.
  hold_id        uuid NOT NULL UNIQUE REFERENCES holds (id),
  event_id       uuid NOT NULL REFERENCES events (id),
  user_id        text NOT NULL,
  amount_cents   integer NOT NULL CHECK (amount_cents >= 0),
  status         order_status NOT NULL DEFAULT 'PENDING_PAYMENT',
  payment_ref    text,
  failure_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_event_status_idx ON orders (event_id, status);
CREATE INDEX orders_user_created_idx ON orders (user_id, created_at DESC);

-- Snapshot of which seats (and at what price) an order covers. Independent of
-- seats.hold_id, which lets us audit for double-selling after the fact.
CREATE TABLE order_seats (
  order_id    uuid NOT NULL REFERENCES orders (id),
  seat_id     uuid NOT NULL REFERENCES seats (id),
  price_cents integer NOT NULL,
  PRIMARY KEY (order_id, seat_id)
);
CREATE INDEX order_seats_seat_id_idx ON order_seats (seat_id);

-- Transactional outbox: domain events are written in the same transaction as
-- the state change, then relayed to RabbitMQ by the worker.
CREATE TABLE outbox (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  aggregate_type text NOT NULL,
  aggregate_id   uuid NOT NULL,
  event_type     text NOT NULL,
  payload        jsonb NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz
);
CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;

-- Inbox / de-duplication for at-least-once message delivery.
CREATE TABLE processed_messages (
  consumer     text NOT NULL,
  message_id   text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, message_id)
);

CREATE TABLE idempotency_keys (
  scope         text NOT NULL,
  key           text NOT NULL,
  request_hash  text NOT NULL,
  status_code   integer,
  response_body jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);
CREATE INDEX idempotency_keys_created_at_idx ON idempotency_keys (created_at);
