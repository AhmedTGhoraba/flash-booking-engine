CREATE TYPE user_role AS ENUM ('customer', 'admin');

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE CHECK (email = lower(email)),
  password_hash text NOT NULL,
  role          user_role NOT NULL DEFAULT 'customer',
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Lets a retry take over a key whose original request died mid-flight.
--   owner_token   fences out the old request if it turns out to be slow, not dead
--   operation_id  survives a takeover, so the retry reuses the same hold id
--   locked_at     when the current owner claimed the key
ALTER TABLE idempotency_keys
  ADD COLUMN owner_token  uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN operation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN locked_at    timestamptz NOT NULL DEFAULT now();
