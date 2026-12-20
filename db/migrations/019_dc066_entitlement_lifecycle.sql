-- DC-066: Pro Plus and annual entitlement lifecycle.
-- Expand-only: two nullable columns on store_subscriptions, two SQL functions and two new tables. Nothing is dropped,
-- renamed or rewritten, so an older API build keeps working against this schema.
-- (018 is reserved by an open pull request; content here does not depend on that number.)
--
-- What this adds, and what it does not:
--   * billing_period / anchor_at: which billing period the product has (monthly or annual) and the instant the
--     monthly allowance windows count from. Both are written by the server from verified store input only.
--     anchor_at is set once and never moved, so a renewal, an upgrade or a downgrade cannot restart the windows.
--   * entitlement_grants: one row per subscription per monthly anniversary window. The primary key is the
--     idempotency key: however many workers, replicas or replayed callbacks race, a window is granted exactly once.
--     A grant row gives the RIGHT to that window's allowance. The size of the allowance still comes from the
--     account's current tier (DC-058 policy), so an upgrade applies at once and what was used stays counted.
--     No backlog is ever created: only the window that is current at the time is granted.
--   * entitlement_transitions: an append-only audit trail of authoritative plan changes (start, renewal, upgrade,
--     downgrade, grace, refund, ...). Keyed like store_events, so a replayed event adds nothing.
-- Nothing here stores receipts, tokens, signed payloads, text, audio or titles. Tasks, schedule, sync and planning
-- never read these tables.
ALTER TABLE store_subscriptions ADD COLUMN billing_period text CHECK (billing_period IN ('monthly','annual'));
ALTER TABLE store_subscriptions ADD COLUMN anchor_at timestamptz;

-- Allowance windows. Month arithmetic is always done from the anchor (never by adding one month to the previous
-- window), so an anchor on the 31st gives the 28th/29th in February and the 31st again in March.
-- Index of the window that contains `at`: 0 for the anchor's own month, never negative. UTC.
CREATE FUNCTION entitlement_window_index(anchor timestamptz, at timestamptz DEFAULT now()) RETURNS integer
LANGUAGE sql STABLE AS $$
  SELECT greatest(0, CASE WHEN s.a + s.k0 * interval '1 month' <= s.u THEN s.k0 ELSE s.k0 - 1 END)
  FROM (SELECT anchor AT TIME ZONE 'UTC' AS a, at AT TIME ZONE 'UTC' AS u,
               ((extract(year FROM at AT TIME ZONE 'UTC') - extract(year FROM anchor AT TIME ZONE 'UTC')) * 12
                + extract(month FROM at AT TIME ZONE 'UTC') - extract(month FROM anchor AT TIME ZONE 'UTC'))::integer AS k0) s
$$;
-- Start of window `k` (and, with k + 1, the end of window k).
CREATE FUNCTION entitlement_window_start(anchor timestamptz, k integer) RETURNS timestamptz
LANGUAGE sql STABLE AS $$
  SELECT ((anchor AT TIME ZONE 'UTC') + k * interval '1 month') AT TIME ZONE 'UTC'
$$;

CREATE TABLE entitlement_grants (
  platform text NOT NULL CHECK (platform IN ('apple','google')),
  subscription_ref text NOT NULL CHECK (subscription_ref ~ '^[A-Za-z0-9._:~-]{1,200}$'),
  window_index integer NOT NULL CHECK (window_index >= 0),
  owner_id uuid NOT NULL REFERENCES user_profiles(owner_id) ON DELETE CASCADE,
  -- The tier and billing period in force when the window was granted (audit only; the live tier decides the size).
  tier text NOT NULL CHECK (tier IN ('pro','pro_plus')),
  billing_period text NOT NULL CHECK (billing_period IN ('monthly','annual')),
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL CHECK (window_end > window_start),
  issued_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, subscription_ref, window_index),
  FOREIGN KEY (platform, subscription_ref) REFERENCES store_subscriptions(platform, subscription_ref) ON DELETE CASCADE
);
CREATE INDEX entitlement_grants_owner ON entitlement_grants(owner_id, window_start DESC);

CREATE TABLE entitlement_transitions (
  platform text NOT NULL CHECK (platform IN ('apple','google')),
  -- The store_events id of the observation that caused the change: replays carry the same id and add nothing.
  event_id text NOT NULL CHECK (event_id ~ '^[A-Za-z0-9._:~-]{1,200}$'),
  subscription_ref text NOT NULL CHECK (subscription_ref ~ '^[A-Za-z0-9._:~-]{1,200}$'),
  owner_id uuid NOT NULL REFERENCES user_profiles(owner_id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('start','renewal','upgrade','downgrade','cancel','resume','grace','recover','hold','refund','expire')),
  from_tier text CHECK (from_tier IN ('pro','pro_plus')),
  to_tier text NOT NULL CHECK (to_tier IN ('pro','pro_plus')),
  from_state text NOT NULL,
  to_state text NOT NULL,
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, event_id)
);
CREATE INDEX entitlement_transitions_owner ON entitlement_transitions(owner_id, occurred_at DESC);
