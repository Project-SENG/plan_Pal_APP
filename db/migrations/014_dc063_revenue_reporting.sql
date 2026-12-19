-- DC-063: revenue reconciliation and contribution reporting.
-- What the business actually collected, earned from ads, spent and gave away in rewards, kept apart from gross revenue.
-- No table here holds an owner id, an email, a store receipt, a purchase token or task content: only store
-- transaction and subscription digests, amounts from the stores' own reports, and the operator who imported them.
-- Numbers that a report does not give (a store fee, a tax, finalized ad earnings) stay NULL. Nothing is estimated.

-- One row per store transaction (purchase, renewal or refund), from the store's financial report or verified notification.
-- The digest is the deduplication key: importing the same report twice, or a renewal from two sources, counts once.
CREATE TABLE revenue_store_transactions (
  platform text NOT NULL CHECK (platform IN ('apple', 'google')),
  transaction_sha256 text NOT NULL CHECK (transaction_sha256 ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('purchase', 'renewal', 'refund')),
  -- For a refund: the transaction it refunds (must be imported first). Refunds of one transaction never exceed it (import check).
  refunds_sha256 text CHECK (refunds_sha256 ~ '^[0-9a-f]{64}$'),
  subscription_sha256 text NOT NULL CHECK (subscription_sha256 ~ '^[0-9a-f]{64}$'),
  product_key text NOT NULL CHECK (product_key IN ('pro_monthly', 'pro_annual', 'pro_plus_monthly', 'pro_plus_annual')),
  -- 'referral' when the store applied a DC-060 referral offer to this transaction; NULL for a regular price.
  offer text CHECK (offer IN ('referral')),
  territory text NOT NULL CHECK (territory ~ '^[A-Z]{2,3}$'),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- What the customer paid (taxes included), as the store reports it. Positive for refunds too; `kind` gives the sign.
  customer_price_minor bigint NOT NULL CHECK (customer_price_minor >= 0),
  tax_minor bigint CHECK (tax_minor >= 0),
  store_fee_minor bigint CHECK (store_fee_minor >= 0),
  -- What the store pays the developer for this transaction. NULL when the report does not say (then net is "incomplete").
  proceeds_minor bigint CHECK (proceeds_minor >= 0),
  occurred_at timestamptz NOT NULL,
  report_ref text NOT NULL CHECK (length(report_ref) BETWEEN 1 AND 200),
  imported_by text NOT NULL CHECK (length(imported_by) BETWEEN 1 AND 100),
  imported_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, transaction_sha256),
  CHECK ((kind = 'refund') = (refunds_sha256 IS NOT NULL)),
  -- When the report gives all three parts they must add up to the customer price: no invented fee.
  CHECK (tax_minor IS NULL OR store_fee_minor IS NULL OR proceeds_minor IS NULL OR tax_minor + store_fee_minor + proceeds_minor = customer_price_minor)
);
CREATE INDEX revenue_store_transactions_time ON revenue_store_transactions(occurred_at);
CREATE INDEX revenue_store_transactions_refunds ON revenue_store_transactions(platform, refunds_sha256) WHERE refunds_sha256 IS NOT NULL;

-- Ad network earnings per day, from the network's own report. Re-importing a day replaces it (estimates become final).
-- Only `finalized_minor` (after the network's invalid-traffic deductions) counts as realized revenue.
CREATE TABLE revenue_ad_days (
  network text NOT NULL CHECK (network IN ('admob', 'sponsored')),
  day date NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  impressions bigint NOT NULL CHECK (impressions >= 0),
  clicks bigint NOT NULL CHECK (clicks >= 0),
  estimated_minor bigint NOT NULL CHECK (estimated_minor >= 0),
  finalized_minor bigint CHECK (finalized_minor >= 0),
  report_ref text NOT NULL CHECK (length(report_ref) BETWEEN 1 AND 200),
  imported_by text NOT NULL CHECK (length(imported_by) BETWEEN 1 AND 100),
  imported_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (network, day, currency)
);

-- Costs from real bills (cloud invoice lines, store program fees, ad-operations tools). AI provider cost is NOT entered
-- here: it is read from DC-048's metered usage_events, so it is never counted twice.
CREATE TABLE revenue_costs (
  category text NOT NULL CHECK (category IN ('infrastructure', 'store_program', 'ad_operations', 'other')),
  month date NOT NULL CHECK (month = date_trunc('month', month)::date),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  source_ref text NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 200),
  note text CHECK (length(note) <= 300),
  imported_by text NOT NULL CHECK (length(imported_by) BETWEEN 1 AND 100),
  imported_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (category, month, currency, source_ref)
);

-- Who imported or read the financial data, and when. Counts and periods only; never amounts or rows.
CREATE TABLE revenue_audit (
  id bigserial PRIMARY KEY,
  operator text NOT NULL CHECK (length(operator) BETWEEN 1 AND 100),
  action text NOT NULL CHECK (action IN ('import_store', 'import_ads', 'import_costs', 'report', 'refused')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX revenue_audit_at ON revenue_audit(at DESC);
