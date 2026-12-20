-- DC-067: verified top-up wallet.
-- DC-058 already holds bought units (usage_wallets: one row per verified purchase, never below zero) and settles every
-- reservation exactly once (plan_usage_ledger). This migration adds what a store-backed wallet needs on top:
--   * wallet_purchases        one row per verified consumable purchase: who bought it, which product, whether the store has been told
--                             it was delivered (consume / acknowledge), and whether it was refunded
--   * wallet_events           store notifications seen, so a repeated callback changes nothing
--   * wallet_refund_notices   a refund that arrived before the purchase was bound to an account
--   * wallet_ledger           a read-only view: credit_grant, debit and revoke entries that sum to the balance
-- Nothing here stores a receipt, a purchase token or a raw store id: only SHA-256 digests, product ids, counts and times.
-- (018 is DC-072, 019 is DC-066 (PR #94). If merge order ever changes, rename this file and update the list in scripts/contracts/test-db.mjs.)

CREATE TABLE wallet_purchases (
  -- Same digest as usage_wallets.source_digest: SHA-256 of "platform:purchase reference".
  purchase_digest text PRIMARY KEY CHECK (purchase_digest ~ '^[0-9a-f]{64}$'),
  owner_id uuid NOT NULL REFERENCES user_profiles(owner_id) ON DELETE CASCADE,
  wallet_id uuid NOT NULL UNIQUE REFERENCES usage_wallets(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('apple','google')),
  product_id text NOT NULL CHECK (char_length(product_id) BETWEEN 1 AND 150),
  unit text NOT NULL CHECK (unit IN ('ai_job','audio_second')),
  units bigint NOT NULL CHECK (units > 0),
  state text NOT NULL DEFAULT 'granted' CHECK (state IN ('granted','refunded')),
  -- Set once the store was told the purchase was delivered (Google consume, or Apple's device-side finish confirmed by the app).
  store_finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  refunded_at timestamptz,
  CHECK ((state = 'refunded') = (refunded_at IS NOT NULL))
);
CREATE INDEX wallet_purchases_owner ON wallet_purchases(owner_id, created_at DESC);

CREATE TABLE wallet_events (
  platform text NOT NULL CHECK (platform IN ('apple','google')),
  event_id text NOT NULL CHECK (char_length(event_id) BETWEEN 1 AND 200),
  purchase_digest text NOT NULL CHECK (purchase_digest ~ '^[0-9a-f]{64}$'),
  event_time timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('refunded','duplicate_refund','noticed')),
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, event_id)
);
CREATE INDEX wallet_events_received ON wallet_events(received_at);

CREATE TABLE wallet_refund_notices (
  purchase_digest text PRIMARY KEY CHECK (purchase_digest ~ '^[0-9a-f]{64}$'),
  event_time timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX wallet_refund_notices_received ON wallet_refund_notices(received_at);

-- The ledger. Credits and debits per account, derived from the rows that already guard the balance, so it cannot disagree with them.
--   grant   a verified purchase added units
--   debit   units held or used by a reservation (a released reservation went back, so it is not a debit; a unit released after the wallet was refunded stays a
--           debit, because it was not given back to the revoked purchase)
--   revoke  a store refund removed the units that were still unused
-- balance = sum(grant) - sum(debit) - sum(revoke), per owner and unit.
CREATE VIEW wallet_ledger AS
  SELECT w.id AS entry_id, w.owner_id, w.unit, 'grant'::text AS kind, w.granted AS units, w.granted_at AS at, w.id AS wallet_id
    FROM usage_wallets w
  UNION ALL
  SELECT l.operation_id, l.owner_id, l.unit, 'debit', l.quantity, coalesce(l.settled_at, l.created_at), l.wallet_id
    FROM plan_usage_ledger l JOIN usage_wallets w ON w.id = l.wallet_id
   WHERE l.source = 'wallet' AND (l.state IN ('reserved','committed') OR (w.state = 'refunded' AND l.settled_at >= w.refunded_at))
  UNION ALL
  SELECT w.id, w.owner_id, w.unit, 'revoke', w.revoked, w.refunded_at, w.id
    FROM usage_wallets w WHERE w.revoked > 0;
