-- contract-approved: SCRUM-82
-- This drops and recreates a CHECK constraint to WIDEN it. The new rule is a superset of the old one (it only adds the value held). No row and no build that reads state is affected.
-- DC-048: a classification job whose owner has used up the usage quota is held for review
-- (visible, retried only on request) instead of being cancelled.
ALTER TABLE jobs DROP CONSTRAINT jobs_state_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_state_check
  CHECK (state IN ('queued','running','held','succeeded','failed','cancelled'));
