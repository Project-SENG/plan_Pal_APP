-- DC-048: held jobs carry the same error envelope as failed jobs, so the error/state pairing must allow 'held'.
ALTER TABLE jobs DROP CONSTRAINT jobs_check2;
ALTER TABLE jobs ADD CONSTRAINT jobs_error_state_check
  CHECK ((state IN ('failed','held')) = (error IS NOT NULL));
