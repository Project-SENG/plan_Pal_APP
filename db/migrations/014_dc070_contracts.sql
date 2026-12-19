-- DC-070: institutional contract lifecycle on top of DC-069 organizations.
-- A contract is the licensed quantity and period for one organization. It is created by finance, not by the client.
-- A client can only CLAIM that an invoice was paid; only a finance operator verifying it moves the contract to active.
-- Rules enforced here, so every API replica agrees:
--   * an organization with a contract never has a seat limit above the contracted quantity
--   * a contract that is pending (unpaid), suspended or past its grace period admits no new member
--   * every finance decision writes an append-only audit row
-- No table here references tasks, lists, plans, notes, voice or commands.

CREATE TABLE organization_contracts (
  org_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  seat_quantity integer NOT NULL CHECK (seat_quantity BETWEEN 1 AND 100),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  grace_days integer NOT NULL DEFAULT 14 CHECK (grace_days BETWEEN 0 AND 90),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'suspended')),
  suspended_reason text CHECK (suspended_reason IS NULL OR char_length(suspended_reason) BETWEEN 1 AND 200),
  activated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK (status <> 'suspended' OR suspended_reason IS NOT NULL)
);

CREATE TABLE organization_invoice_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  reference text NOT NULL CHECK (reference ~ '^[A-Za-z0-9._/-]{1,64}$'),
  note text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 200),
  state text NOT NULL DEFAULT 'claimed' CHECK (state IN ('claimed', 'verified', 'rejected')),
  claimed_by uuid REFERENCES user_profiles(owner_id) ON DELETE SET NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES user_profiles(owner_id) ON DELETE SET NULL,
  decided_at timestamptz,
  decision_note text CHECK (decision_note IS NULL OR char_length(decision_note) BETWEEN 1 AND 200),
  CHECK ((state = 'claimed') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX organization_invoice_claims_reference ON organization_invoice_claims (org_id, lower(reference)) WHERE state <> 'rejected';
CREATE INDEX organization_invoice_claims_open ON organization_invoice_claims (claimed_at) WHERE state = 'claimed';

-- Append-only record of finance decisions. No foreign key to the organization: the record outlives it.
-- detail holds references and counts only, never contact data. The one allowed change is erasing the actor's id.
CREATE TABLE organization_contract_audit (
  id bigserial PRIMARY KEY,
  org_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('terms_set', 'claim_decided', 'activated', 'suspended', 'reinstated')),
  actor uuid REFERENCES user_profiles(owner_id) ON DELETE SET NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX organization_contract_audit_org ON organization_contract_audit (org_id, id);

CREATE FUNCTION dc070_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.actor IS NULL AND OLD.actor IS NOT NULL
     AND (NEW.id, NEW.org_id, NEW.action, NEW.detail, NEW.at) IS NOT DISTINCT FROM (OLD.id, OLD.org_id, OLD.action, OLD.detail, OLD.at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'the contract audit is append-only' USING ERRCODE = 'P0695';
END $$;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON organization_contract_audit FOR EACH ROW EXECUTE FUNCTION dc070_audit_append_only();

-- The state a contract is in right now. Stored status says what finance decided; the dates say what time did.
CREATE FUNCTION dc070_contract_state(status text, starts_at timestamptz, ends_at timestamptz, grace_days integer) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN status = 'suspended' THEN 'suspended'
    WHEN status = 'pending' OR now() < starts_at THEN 'pending'
    WHEN now() <= ends_at THEN 'active'
    WHEN now() <= ends_at + make_interval(days => grace_days) THEN 'grace'
    ELSE 'expired'
  END
$$;

-- Seat guard, replacing DC-069's: a contract that is not active or in grace admits no new member (P0693).
CREATE OR REPLACE FUNCTION dc069_seat_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cap integer; used integer; contract organization_contracts%ROWTYPE;
BEGIN
  SELECT seat_limit INTO cap FROM organizations WHERE id = NEW.org_id FOR UPDATE;
  IF cap IS NULL THEN RAISE EXCEPTION 'organization not found' USING ERRCODE = 'foreign_key_violation'; END IF;
  SELECT * INTO contract FROM organization_contracts WHERE org_id = NEW.org_id;
  IF FOUND AND dc070_contract_state(contract.status, contract.starts_at, contract.ends_at, contract.grace_days) NOT IN ('active', 'grace') THEN
    RAISE EXCEPTION 'the contract does not admit new members' USING ERRCODE = 'P0693';
  END IF;
  SELECT count(*) INTO used FROM organization_members WHERE org_id = NEW.org_id;
  IF used >= cap THEN RAISE EXCEPTION 'no free seat' USING ERRCODE = 'P0691'; END IF;
  RETURN NEW;
END $$;

-- Seat limit guard, replacing DC-069's: never below the members seated, never above the contracted quantity (P0694).
CREATE OR REPLACE FUNCTION dc069_seat_limit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE quantity integer;
BEGIN
  IF NEW.seat_limit < (SELECT count(*) FROM organization_members WHERE org_id = NEW.id) THEN
    RAISE EXCEPTION 'seat limit is below the active members' USING ERRCODE = 'P0691';
  END IF;
  SELECT seat_quantity INTO quantity FROM organization_contracts WHERE org_id = NEW.id;
  IF quantity IS NOT NULL AND NEW.seat_limit > quantity THEN
    RAISE EXCEPTION 'seat limit is above the contracted quantity' USING ERRCODE = 'P0694';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE FUNCTION dc070_contract_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TRIGGER contract_touch BEFORE UPDATE ON organization_contracts FOR EACH ROW EXECUTE FUNCTION dc070_contract_touch();
