-- DC-071: organization budgets and privacy enforcement.
-- Institutional AI spend is kept apart from personal spend and from task content.
--   * An organization has money and token caps (day and month, aggregate and per seat). They are checked and reserved in the
--     SAME transaction as the DC-065 reservation, under an advisory lock keyed by the organization, so two members racing
--     for the last of the budget cannot both win.
--   * A funded call names its organization (explicit funding context). A reservation with class 'org' never touches the
--     personal plan, the DC-067 wallet, a funded-test-account allowance or the personal month counters (budget_period_owner).
--   * Spend entries are append-only facts keyed by operation id. They carry a pseudonymous seat id, never a person id,
--     and never any text: numbers, labels and ids only.
-- Every cap is ASSUMED until the owner approves the unit economics. Nothing here is an approved price.
-- Expand-only. Nothing in this file references tasks, lists, plans, notes, voice or commands.
-- contract-approved: DC-071
-- Widening a CHECK needs DROP CONSTRAINT, which the expand-only lint refuses (the same case as DC-056, migration 011). It removes
-- nothing an older build reads: the new check accepts every value the old one did, and an older build never writes the new value
-- 'org' (only an organization-funded call, which an older build cannot make, does). Reviewer: confirm.
-- (021 is left free for the open DC-073 pull request; the number does not matter to the content.)

ALTER TABLE budget_reservation DROP CONSTRAINT budget_reservation_class_check;
-- NOT VALID: the migration runner holds one transaction, so a validating scan here would keep the ACCESS EXCLUSIVE lock of the DROP while
-- it reads a table that is never purged. The new check is wider than the old one, so every existing row satisfies it. The constraint is
-- enforced for every new row at once; validate it afterwards without a write lock (docs/runbooks/organization-budgets.md, Operations).
ALTER TABLE budget_reservation ADD CONSTRAINT budget_reservation_class_check CHECK (class IN ('pro','pro_plus','wallet','funded','org')) NOT VALID;

-- Caps per organization. Set by a finance operator, never by the organization itself. No row = the organization has no
-- funded AI at all. 0 = nothing may be spent in that period.
CREATE TABLE org_budgets (
  org_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  funding_state text NOT NULL DEFAULT 'active' CHECK (funding_state IN ('active','suspended')),
  suspended_reason text CHECK (suspended_reason IS NULL OR char_length(suspended_reason) BETWEEN 1 AND 200),
  -- aggregate caps for the whole organization (micro-USD from the DC-048 price book, ASSUMED; tokens)
  org_day_micros bigint NOT NULL CHECK (org_day_micros BETWEEN 0 AND 1000000000000),
  org_day_tokens bigint NOT NULL CHECK (org_day_tokens BETWEEN 0 AND 1000000000000),
  org_month_micros bigint NOT NULL CHECK (org_month_micros BETWEEN 0 AND 1000000000000),
  org_month_tokens bigint NOT NULL CHECK (org_month_tokens BETWEEN 0 AND 1000000000000),
  -- caps for each seat on its own
  seat_day_micros bigint NOT NULL CHECK (seat_day_micros BETWEEN 0 AND 1000000000000),
  seat_day_tokens bigint NOT NULL CHECK (seat_day_tokens BETWEEN 0 AND 1000000000000),
  seat_month_micros bigint NOT NULL CHECK (seat_month_micros BETWEEN 0 AND 1000000000000),
  seat_month_tokens bigint NOT NULL CHECK (seat_month_tokens BETWEEN 0 AND 1000000000000),
  -- false until the owner has approved the values (unit economics)
  approved boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((funding_state = 'suspended') = (suspended_reason IS NOT NULL))
);

-- One seat per (organization, person) that ever used organization funding. The seat id is a pseudonym: reports and spend
-- entries name the seat, never the person. When the account is erased the person link is cleared and the seat (with its
-- history) stays as organization data. A person who leaves and rejoins gets the same seat back, so the caps do not reset.
CREATE TABLE org_budget_seats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid REFERENCES user_profiles(owner_id) ON DELETE SET NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, user_id),
  UNIQUE (org_id, ordinal)
);

-- Counters, same shape as budget_period_owner: reserved = worst case of open reservations, spent = incurred cost of closed
-- ones. A cap holds when reserved + spent + new <= cap, checked and taken in one conditional upsert.
CREATE TABLE org_budget_period (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('day','month')),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL CHECK (period_end > period_start),
  reserved_micros bigint NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
  spent_micros bigint NOT NULL DEFAULT 0 CHECK (spent_micros >= 0),
  reserved_tokens bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  spent_tokens bigint NOT NULL DEFAULT 0 CHECK (spent_tokens >= 0),
  PRIMARY KEY (org_id, kind, period_start)
);
CREATE TABLE org_budget_seat_period (
  seat_id uuid NOT NULL REFERENCES org_budget_seats(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('day','month')),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL CHECK (period_end > period_start),
  reserved_micros bigint NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
  spent_micros bigint NOT NULL DEFAULT 0 CHECK (spent_micros >= 0),
  reserved_tokens bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  spent_tokens bigint NOT NULL DEFAULT 0 CHECK (spent_tokens >= 0),
  PRIMARY KEY (seat_id, kind, period_start)
);

-- The organization side of one DC-065 reservation (class 'org'). It goes with the reservation row when the account is
-- erased; an open one gives its reserved amounts back first (trigger below), so a counter never keeps a ghost.
CREATE TABLE org_budget_reservation (
  operation_id uuid PRIMARY KEY REFERENCES budget_reservation(operation_id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  seat_id uuid NOT NULL REFERENCES org_budget_seats(id) ON DELETE CASCADE,
  est_micros bigint NOT NULL CHECK (est_micros >= 0),
  est_tokens bigint NOT NULL CHECK (est_tokens >= 0),
  day_start timestamptz NOT NULL,
  month_start timestamptz NOT NULL,
  open boolean NOT NULL DEFAULT true
);
CREATE INDEX org_budget_reservation_open ON org_budget_reservation(org_id) WHERE open;

-- Spend entries: one per closed organization-funded operation, append-only, no person and no text. Deliberately no foreign
-- key to the reservation, the seat or the organization: the record is organization financial data and outlives the account
-- of the person who made the call (as the DC-070 contract audit outlives its organization).
CREATE TABLE org_budget_spend (
  id bigserial PRIMARY KEY,
  operation_id uuid NOT NULL UNIQUE,
  org_id uuid NOT NULL,
  seat_id uuid NOT NULL,
  feature text NOT NULL CHECK (feature IN ('command','voice','classification')),
  outcome text NOT NULL CHECK (outcome IN ('committed','failed','reconciled')),
  basis text NOT NULL CHECK (basis IN ('reported','estimated')),
  micros bigint NOT NULL CHECK (micros >= 0),
  tokens bigint NOT NULL CHECK (tokens >= 0),
  price_version text NOT NULL CHECK (price_version ~ '^[A-Za-z0-9._:-]{1,60}$'),
  day_start timestamptz NOT NULL,
  month_start timestamptz NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX org_budget_spend_org_time ON org_budget_spend(org_id, occurred_at DESC);

CREATE FUNCTION dc071_spend_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'org_budget_spend entries are append-only' USING ERRCODE = 'PE411';
END $$;
CREATE TRIGGER org_budget_spend_no_update BEFORE UPDATE ON org_budget_spend FOR EACH ROW EXECUTE FUNCTION dc071_spend_immutable();

-- An account erasure deletes budget_reservation rows (cascade). If the call was still open, its reserved amounts return to
-- the organization and seat counters; nothing was spent. Closed ones changed no reservation amount, so nothing is released.
CREATE FUNCTION dc071_release_open_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.open THEN
    UPDATE org_budget_period SET reserved_micros = GREATEST(0, reserved_micros - OLD.est_micros), reserved_tokens = GREATEST(0, reserved_tokens - OLD.est_tokens)
     WHERE org_id = OLD.org_id AND ((kind = 'day' AND period_start = OLD.day_start) OR (kind = 'month' AND period_start = OLD.month_start));
    UPDATE org_budget_seat_period SET reserved_micros = GREATEST(0, reserved_micros - OLD.est_micros), reserved_tokens = GREATEST(0, reserved_tokens - OLD.est_tokens)
     WHERE seat_id = OLD.seat_id AND ((kind = 'day' AND period_start = OLD.day_start) OR (kind = 'month' AND period_start = OLD.month_start));
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER release_open_reservation BEFORE DELETE ON org_budget_reservation FOR EACH ROW EXECUTE FUNCTION dc071_release_open_reservation();

-- The one lock that serializes every organization-funded reservation and settlement of one organization. Transaction-scoped.
-- Lock order everywhere: owner profile, then this lock, then the organization rows, then the seat rows.
CREATE FUNCTION dc071_lock_org(org uuid) RETURNS void LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('planpal:org-budget:' || org::text, 0))
$$;
