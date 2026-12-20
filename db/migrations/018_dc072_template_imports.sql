-- DC-072: template imports. The catalog itself is reviewed data in config/templates (with its own content lock),
-- not database rows; this table records what each person imported, so a retry replays and a repeat is a choice.
-- Numbered 018: 015 is DC-069, 016 is DC-070 (PR #88) and 017 is DC-065 (PR #90). The runner applies files in
-- name order and skips the ones already applied, so a gap left by a PR that is not merged yet is harmless.
--
-- No task content is stored here: only ids, the pack version and its content hash. Erasing the account removes the rows.

CREATE TABLE template_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES user_profiles(owner_id) ON DELETE CASCADE,
  template_id uuid NOT NULL,
  template_version integer NOT NULL CHECK (template_version BETWEEN 1 AND 999),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  start_date date NOT NULL,
  list_id uuid,
  list_created boolean NOT NULL,
  task_ids uuid[] NOT NULL CHECK (cardinality(task_ids) BETWEEN 1 AND 30),
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  undone_at timestamptz,
  removed_count integer CHECK (removed_count BETWEEN 0 AND 30),
  kept_count integer CHECK (kept_count BETWEEN 0 AND 30),
  -- One key, one import: a retry after a lost answer finds this row instead of creating a second task set.
  UNIQUE (owner_id, idempotency_key),
  -- The target list may be deleted later; the import record stays and forgets the list.
  FOREIGN KEY (owner_id, list_id) REFERENCES task_lists(owner_id, id) ON DELETE SET NULL (list_id),
  CHECK ((undone_at IS NULL) = (removed_count IS NULL) AND (removed_count IS NULL) = (kept_count IS NULL))
);
CREATE INDEX template_imports_owner ON template_imports(owner_id, template_id, created_at DESC);
