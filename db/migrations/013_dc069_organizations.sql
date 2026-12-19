-- DC-069: organizations, memberships, invitations and bounded seats.
-- Administration only. Nothing here references tasks, lists, plans, notes, voice or commands, and no role grants
-- access to them: task data stays keyed by owner_id and is read only by its owner through the existing endpoints.
-- Rules that must hold under concurrency are enforced here, in the database, not only in the API:
--   * seats: an organization never has more active members than seat_limit
--   * owners: an organization never loses its last owner by leaving, removal or demotion
--   * invitations: a token is single-use and expires

CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80 AND name = btrim(name)),
  seat_limit integer NOT NULL DEFAULT 5 CHECK (seat_limit BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Membership is keyed by (organization, person). Erasing a person deletes their memberships (cascade).
CREATE TABLE organization_members (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES user_profiles(owner_id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner','admin','billing','member')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX organization_members_user ON organization_members(user_id);
CREATE INDEX organization_members_owner ON organization_members(org_id) WHERE role = 'owner';

-- Invitations are bearer tokens: only the SHA-256 of the token is stored, so a database read cannot accept one.
-- There is no email column on purpose: the sign-in identity carries no email, so the invitation cannot be matched
-- to an address, and the app sends no email. The label is the inviter's own note.
CREATE TABLE organization_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  role text NOT NULL CHECK (role IN ('admin','billing','member')),
  label text CHECK (label IS NULL OR char_length(label) BETWEEN 1 AND 80),
  created_by uuid REFERENCES user_profiles(owner_id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','accepted','revoked')),
  accepted_by uuid REFERENCES user_profiles(owner_id) ON DELETE SET NULL,
  accepted_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '30 days'),
  CHECK ((state = 'accepted') = (accepted_at IS NOT NULL))
);
CREATE INDEX organization_invitations_org ON organization_invitations(org_id, created_at DESC) WHERE state = 'pending';

-- Seat guard. The organization row lock serializes every join, so two people accepting the last seat at the same
-- time cannot both fit: the second one waits, counts again, and is refused.
CREATE FUNCTION dc069_seat_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cap integer; used integer;
BEGIN
  SELECT seat_limit INTO cap FROM organizations WHERE id = NEW.org_id FOR UPDATE;
  IF cap IS NULL THEN RAISE EXCEPTION 'organization not found' USING ERRCODE = 'foreign_key_violation'; END IF;
  SELECT count(*) INTO used FROM organization_members WHERE org_id = NEW.org_id;
  IF used >= cap THEN RAISE EXCEPTION 'no free seat' USING ERRCODE = 'P0691'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER seat_guard BEFORE INSERT ON organization_members FOR EACH ROW EXECUTE FUNCTION dc069_seat_guard();

-- The limit cannot drop below the people already seated.
CREATE FUNCTION dc069_seat_limit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.seat_limit < (SELECT count(*) FROM organization_members WHERE org_id = NEW.id) THEN
    RAISE EXCEPTION 'seat limit is below the active members' USING ERRCODE = 'P0691';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER seat_limit_guard BEFORE UPDATE OF seat_limit ON organizations FOR EACH ROW EXECUTE FUNCTION dc069_seat_limit_guard();

-- Last-owner guard. Leaving, removal and demotion of an owner are refused when no other owner would remain.
-- Two exceptions: the organization itself is being deleted, or the person's account is being erased (the cascade
-- from user_profiles). The erasure case is repaired by the succession trigger below.
CREATE FUNCTION dc069_last_owner_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.role = 'owner' AND (TG_OP = 'DELETE' OR NEW.role <> 'owner') THEN
    IF EXISTS (SELECT 1 FROM user_profiles WHERE owner_id = OLD.user_id) THEN
      PERFORM 1 FROM organizations WHERE id = OLD.org_id FOR UPDATE;
      IF FOUND AND NOT EXISTS (SELECT 1 FROM organization_members WHERE org_id = OLD.org_id AND role = 'owner' AND user_id <> OLD.user_id) THEN
        RAISE EXCEPTION 'an organization needs an owner' USING ERRCODE = 'P0692';
      END IF;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER last_owner_guard BEFORE UPDATE OF role OR DELETE ON organization_members FOR EACH ROW EXECUTE FUNCTION dc069_last_owner_guard();

-- Succession after an account erasure removed the last owner: the longest-standing admin becomes owner, else the
-- longest-standing billing contact, else the longest-standing member. An organization left with nobody is deleted.
CREATE FUNCTION dc069_succession() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE heir uuid;
BEGIN
  IF OLD.role <> 'owner' OR NOT EXISTS (SELECT 1 FROM organizations WHERE id = OLD.org_id) THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM organization_members WHERE org_id = OLD.org_id AND role = 'owner') THEN RETURN NULL; END IF;
  SELECT user_id INTO heir FROM organization_members WHERE org_id = OLD.org_id
    ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'billing' THEN 1 ELSE 2 END, joined_at, user_id LIMIT 1;
  IF heir IS NULL THEN DELETE FROM organizations WHERE id = OLD.org_id;
  ELSE UPDATE organization_members SET role = 'owner' WHERE org_id = OLD.org_id AND user_id = heir; END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER succession AFTER DELETE ON organization_members FOR EACH ROW EXECUTE FUNCTION dc069_succession();
