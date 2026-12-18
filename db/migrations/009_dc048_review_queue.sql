-- DC-048: a classification job whose owner has used up the usage quota is held for review
-- (visible, retried only on request) instead of being cancelled.
ALTER TABLE jobs DROP CONSTRAINT jobs_state_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_state_check
  CHECK (state IN ('queued','running','held','succeeded','failed','cancelled'));
