-- contract-approved: SCRUM-82
-- This drops and recreates a CHECK constraint to WIDEN it. The new rule is looser than the old one: it also lets a held job carry an error. Every row and write that passed the old rule still passes.
-- DC-048: held jobs carry the same error envelope as failed jobs, so the error/state pairing must allow 'held'.
-- The original rule was created without a name in migration 002, so PostgreSQL chose it (jobs_check2 on 16). A
-- different PostgreSQL version may number unnamed checks differently, so the old rule is found by what it says.
DO $$
DECLARE
  old_name text;
BEGIN
  FOR old_name IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'jobs'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%(state = ''failed''::text) = (error IS NOT NULL)%'
  LOOP
    EXECUTE format('ALTER TABLE jobs DROP CONSTRAINT %I', old_name);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'jobs'::regclass AND conname = 'jobs_error_state_check') THEN
    RAISE EXCEPTION 'jobs_error_state_check already exists';
  END IF;
END $$;
ALTER TABLE jobs ADD CONSTRAINT jobs_error_state_check
  CHECK ((state IN ('failed','held')) = (error IS NOT NULL));
