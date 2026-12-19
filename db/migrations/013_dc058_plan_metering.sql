-- DC-058: plan-aware metering.
-- Paid provider work (AI requests, voice seconds) is counted against the account's plan for the current period,
-- or against units the account bought (a wallet). Free core (tasks, lists, sync, manual and automatic planning)
-- never reads these tables. Nothing here stores text, audio, titles, store receipts or tokens.

-- One counter per account, unit and plan period (calendar month, UTC, database clock). The limit is not stored:
-- it comes from the account's plan at the moment of each reservation, so an upgrade or downgrade applies at once
-- and what was already used stays counted.
CREATE TABLE plan_usage (
  owner_id uuid NOT NULL REFERENCES user_profiles(owner_id) ON DELETE CASCADE,
  unit text NOT NULL CHECK (unit IN ('ai_job','audio_second')),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL CHECK (period_end > period_start),
  used bigint NOT NULL CHECK (used >= 0),
  PRIMARY KEY (owner_id, unit, period_start)
);

-- Purchased units. A wallet grants exactly its paid units, once (unique source digest), and never goes below zero.
-- A store refund revokes what is still unused; units already used stay used, because the provider cost was incurred.
CREATE TABLE usage_wallets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES user_profiles(owner_id) ON DELETE CASCADE,
  -- SHA-256 (hex) of "platform:purchase reference". The reference itself is not stored.
  source_digest text NOT NULL UNIQUE CHECK (source_digest ~ '^[0-9a-f]{64}$'),
  unit text NOT NULL CHECK (unit IN ('ai_job','audio_second')),
  granted bigint NOT NULL CHECK (granted > 0),
  consumed bigint NOT NULL DEFAULT 0 CHECK (consumed >= 0),
  revoked bigint NOT NULL DEFAULT 0 CHECK (revoked >= 0),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','refunded')),
  granted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  refunded_at timestamptz,
  CHECK (consumed + revoked <= granted),
  CHECK ((state = 'refunded') = (refunded_at IS NOT NULL))
);
CREATE INDEX usage_wallets_owner ON usage_wallets(owner_id, unit) WHERE state = 'active';

-- One row per reservation (operation id). 'reserved' moves exactly once to 'committed' (the provider was used)
-- or 'released' (the call failed: the customer gets the units back; DC-048's usage_events keep the provider cost).
CREATE TABLE plan_usage_ledger (
  operation_id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES user_profiles(owner_id) ON DELETE CASCADE,
  feature text NOT NULL CHECK (feature IN ('command','voice','classification')),
  unit text NOT NULL CHECK (unit IN ('ai_job','audio_second')),
  quantity bigint NOT NULL CHECK (quantity > 0),
  source text NOT NULL CHECK (source IN ('plan','wallet')),
  tier text CHECK (tier IN ('pro','pro_plus')),
  wallet_id uuid REFERENCES usage_wallets(id) ON DELETE CASCADE,
  period_start timestamptz,
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','committed','released')),
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CHECK ((source = 'plan') = (period_start IS NOT NULL AND tier IS NOT NULL AND wallet_id IS NULL)),
  CHECK ((source = 'wallet') = (wallet_id IS NOT NULL)),
  CHECK ((state = 'reserved') = (settled_at IS NULL))
);
CREATE INDEX plan_usage_ledger_owner ON plan_usage_ledger(owner_id, created_at DESC);
CREATE INDEX plan_usage_ledger_open ON plan_usage_ledger(created_at) WHERE state = 'reserved';
