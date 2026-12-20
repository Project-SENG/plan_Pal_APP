-- DC-073: paid template-pack ownership.
-- A paid pack of the DC-072 catalog is a NON-CONSUMABLE store product. A verified purchase unlocks it for the account (owner_id),
-- so every device of that account sees it. Ownership is not a plan and not an AI allowance: nothing here touches usage_wallets,
-- plan_usage or store_subscriptions.
--   * template_pack_ownership      one row per (account, pack): owned or revoked, and the purchase that currently backs it
--   * template_pack_purchases      one row per verified store purchase of a pack: bound to one account for good, refunded or not
--   * template_pack_events         store notifications seen, so a repeated callback changes nothing
--   * template_pack_refund_notices a refund that arrived before its purchase was bound to an account
-- Nothing here stores a receipt, a purchase token or a raw store transaction id: only SHA-256 digests, product ids and times.
-- (020 is DC-067. If merge order ever changes, rename this file and update the list in scripts/contracts/test-db.mjs.)

CREATE TABLE template_pack_purchases (
  -- SHA-256 of "platform:store transaction id" (same digest rule as wallet_purchases). A purchase belongs to ONE account, forever.
  purchase_digest text PRIMARY KEY CHECK (purchase_digest ~ '^[0-9a-f]{64}$'),
  owner_id uuid NOT NULL REFERENCES user_profiles(owner_id) ON DELETE CASCADE,
  pack_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('apple','google')),
  product_id text NOT NULL CHECK (char_length(product_id) BETWEEN 1 AND 150),
  state text NOT NULL DEFAULT 'granted' CHECK (state IN ('granted','refunded')),
  -- Set once the store was told the purchase was delivered (Google acknowledge, or Apple's device-side finish confirmed by the app).
  store_finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  refunded_at timestamptz,
  CHECK ((state = 'refunded') = (refunded_at IS NOT NULL))
);
CREATE INDEX template_pack_purchases_owner ON template_pack_purchases(owner_id, pack_id, created_at DESC);

CREATE TABLE template_pack_ownership (
  owner_id uuid NOT NULL REFERENCES user_profiles(owner_id) ON DELETE CASCADE,
  pack_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('owned','revoked')),
  platform text NOT NULL CHECK (platform IN ('apple','google')),
  product_id text NOT NULL CHECK (char_length(product_id) BETWEEN 1 AND 150),
  -- The granted purchase that backs an owned row; the last backing purchase of a revoked row.
  purchase_digest text NOT NULL REFERENCES template_pack_purchases(purchase_digest) ON DELETE CASCADE CHECK (purchase_digest ~ '^[0-9a-f]{64}$'),
  acquired_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, pack_id),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);

CREATE TABLE template_pack_events (
  platform text NOT NULL CHECK (platform IN ('apple','google')),
  event_id text NOT NULL CHECK (char_length(event_id) BETWEEN 1 AND 200),
  purchase_digest text NOT NULL CHECK (purchase_digest ~ '^[0-9a-f]{64}$'),
  event_time timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('revoked','duplicate_refund','noticed')),
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, event_id)
);
CREATE INDEX template_pack_events_received ON template_pack_events(received_at);

CREATE TABLE template_pack_refund_notices (
  purchase_digest text PRIMARY KEY CHECK (purchase_digest ~ '^[0-9a-f]{64}$'),
  event_time timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX template_pack_refund_notices_received ON template_pack_refund_notices(received_at);
