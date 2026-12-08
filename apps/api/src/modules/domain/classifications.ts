/**
 * DC-010 persistence for the classification service (PostgreSQL, DC-002 tables).
 *
 * The service calls the AI provider (DC-009) BETWEEN two short transactions,
 * so no database transaction or row lock is held during a provider call:
 *   1. read task / profile / locks / availability / blocks (owner-scoped)
 *   2. provider + deterministic policy (no database)
 *   3. save: re-lock the task row and re-check task version, context version
 *      and user locks; a stale result is discarded, never written over newer state.
 *
 * Every query is owner-scoped and parameterized.
 */
import type { AvailabilitySnapshot, ReservedBlock } from '@plan-pal/domain/classification';
import type { ContractUserProfile } from '../classification/contract.js';
import type {
  Classification, ClassificationServiceDeps, ServiceTask, StoredClassificationState,
} from '../classification/policy-service.js';
import { lockProfile, type Client } from './http.js';
import { readOwnedProfile } from './profiles.js';

/** Matches DatabaseDependency.transaction in apps/api/src/database.ts. */
export type Transactor = { transaction?<T>(run: (client: Client) => Promise<T>): Promise<T> };

/** UTC instant text without fractional seconds (DC-002 UTCInstant). */
const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

export async function readTaskForClassification(client: Client, owner: string, id: string): Promise<ServiceTask | null> {
  const { rows } = await client.query<ServiceTask>(`
    SELECT id, owner_id, version::float8 AS version, title, notes, consequence, duration_minutes,
      ${utc('due_at')} AS due_at, goal_id, status
    FROM tasks WHERE owner_id=$1 AND id=$2`, [owner, id]);
  return rows[0] ?? null;
}

export async function readProfileContext(client: Client, owner: string): Promise<ContractUserProfile> {
  const profile = await readOwnedProfile(client, owner);
  return {
    owner_id: profile.owner_id,
    timezone: profile.timezone,
    context_version: profile.context_version,
    goals: profile.goals,
    responsibilities: profile.responsibilities,
  };
}

/**
 * Current locks. Clarification confirmations ("no deadline", "no time-sensitive
 * consequence") have no DC-002 column yet; DC-011 records clarification answers
 * and will supply them. Until then they are false.
 */
export async function readClassificationState(client: Client, owner: string, taskId: string): Promise<StoredClassificationState | null> {
  const { rows } = await client.query<{ important: boolean | null; urgent: boolean | null; important_lock: boolean; urgent_lock: boolean }>(
    'SELECT important, urgent, important_lock, urgent_lock FROM classifications WHERE owner_id=$1 AND task_id=$2', [owner, taskId]);
  const row = rows[0];
  if (!row) return null;
  return {
    locks: { important_lock: row.important_lock, important: row.important, urgent_lock: row.urgent_lock, urgent: row.urgent },
    confirmations: { no_deadline: false, no_time_sensitive_consequence: false },
  };
}

/**
 * Interim read-only adapter for the availability interface agreed with B
 * (getAvailabilitySnapshot(ownerId, fromUtc, toUtc)). It reads the DC-002
 * `availability` table that DC-014 will write. Replace it with DC-014's own
 * module when that merges; the DC-014 integration test is a DC-010 closure gate.
 */
export async function readAvailabilitySnapshot(client: Client, owner: string, fromUtc: string, toUtc: string): Promise<AvailabilitySnapshot> {
  const profile = await client.query<{ timezone: string; schedule_version: number }>(
    'SELECT timezone, schedule_version::float8 AS schedule_version FROM user_profiles WHERE owner_id=$1', [owner]);
  const { rows } = await client.query<AvailabilitySnapshot['intervals'][number]>(`
    SELECT id, owner_id, version::float8 AS version, ${utc('start_at')} AS start_at, ${utc('end_at')} AS end_at
    FROM availability WHERE owner_id=$1 AND start_at < $3::timestamptz AND end_at > $2::timestamptz
    ORDER BY start_at, id`, [owner, fromUtc, toUtc]);
  return {
    owner_id: owner,
    timezone: profile.rows[0]?.timezone ?? 'UTC',
    version: profile.rows[0]?.schedule_version ?? 1,
    intervals: rows,
  };
}

/** Saved schedule blocks (never proposals) overlapping the range. */
export async function readReservedBlocks(client: Client, owner: string, fromUtc: string, toUtc: string): Promise<ReservedBlock[]> {
  const { rows } = await client.query<ReservedBlock>(`
    SELECT id, task_id, ${utc('start_at')} AS start_at, ${utc('end_at')} AS end_at
    FROM schedule_blocks WHERE owner_id=$1 AND start_at < $3::timestamptz AND end_at > $2::timestamptz
    ORDER BY start_at, id`, [owner, fromUtc, toUtc]);
  return rows;
}

type PreviousRow = {
  important: boolean | null; urgent: boolean | null; quadrant: string | null; state: string;
  important_lock: boolean; urgent_lock: boolean;
};

/**
 * Upsert the current classification and record a change-history entry when
 * the outcome changed. Returns "stale" (and writes nothing) if, since the
 * inputs were read, the task version, the context version, the user's locks
 * (flags or locked values) or, when capacity was used, the availability
 * version have changed.
 *
 * The availability version is `user_profiles.schedule_version`, matching the
 * interim `readAvailabilitySnapshot` below; it moves to DC-014's version when
 * DC-014's module replaces that adapter.
 */
export async function saveClassification(
  client: Client, owner: string, c: Classification, expectedTaskVersion: number,
  expectedAvailabilityVersion: number | null = null, manualOverride = false,
): Promise<'saved' | 'stale'> {
  // Lock order is the same as task and profile editing (createTask / patchTask in tasks.ts):
  // user_profiles (the team's lockProfile, FOR UPDATE) -> tasks -> classifications.
  // One order everywhere means these transactions cannot deadlock each other.
  const profile = await lockProfile(client, owner);
  if (Number(profile.context_version) !== c.context_version) return 'stale';

  const task = await client.query<{ version: number }>(
    'SELECT version::float8 AS version FROM tasks WHERE owner_id=$1 AND id=$2 FOR UPDATE', [owner, c.task_id]);
  if (!task.rows[0] || task.rows[0].version !== expectedTaskVersion) return 'stale';

  if (expectedAvailabilityVersion !== null) {
    // The profile row is already locked above, so this read cannot change before commit.
    const schedule = await client.query<{ schedule_version: number }>(
      'SELECT schedule_version::float8 AS schedule_version FROM user_profiles WHERE owner_id=$1', [owner]);
    if (schedule.rows[0]?.schedule_version !== expectedAvailabilityVersion) return 'stale';
  }

  const previous = (await client.query<PreviousRow>(
    `SELECT important, urgent, quadrant, state, important_lock, urgent_lock
     FROM classifications WHERE owner_id=$1 AND task_id=$2 FOR UPDATE`, [owner, c.task_id])).rows[0];
  if (previous) {
    if (!manualOverride && c.source === 'evidence_policy' &&
        (previous.important_lock !== c.important_lock || previous.urgent_lock !== c.urgent_lock)) return 'stale';
    // A locked value the user changed meanwhile is never overwritten.
    if (!manualOverride && c.source === 'evidence_policy') {
      if (previous.important_lock && previous.important !== null && previous.important !== c.important) return 'stale';
      if (previous.urgent_lock && previous.urgent !== null && previous.urgent !== c.urgent) return 'stale';
    }
  }

  const written = await client.query(`
    INSERT INTO classifications AS cl (task_id, owner_id, important, urgent, quadrant, state, source, explanation,
      reason_codes, evidence_refs, evidence, policy_version, context_version, model_id, classified_at,
      important_lock, urgent_lock, stale)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text[],$10::jsonb,$11::jsonb,$12,$13,$14,$15::timestamptz,$16,$17,false)
    ON CONFLICT (task_id) DO UPDATE SET
      important=EXCLUDED.important, urgent=EXCLUDED.urgent, quadrant=EXCLUDED.quadrant, state=EXCLUDED.state,
      source=EXCLUDED.source, explanation=EXCLUDED.explanation, reason_codes=EXCLUDED.reason_codes,
      evidence_refs=EXCLUDED.evidence_refs, evidence=EXCLUDED.evidence, policy_version=EXCLUDED.policy_version,
      context_version=EXCLUDED.context_version, model_id=EXCLUDED.model_id, classified_at=EXCLUDED.classified_at,
      important_lock=EXCLUDED.important_lock, urgent_lock=EXCLUDED.urgent_lock, stale=false
    WHERE cl.owner_id=EXCLUDED.owner_id`, [
    c.task_id, owner, c.important, c.urgent, c.quadrant, c.state, c.source, c.explanation,
    c.reason_codes, JSON.stringify(c.evidence_refs), c.evidence === null ? null : JSON.stringify(c.evidence),
    c.policy_version, c.context_version, c.model_id, c.classified_at, c.important_lock, c.urgent_lock,
  ]);
  if (written.rowCount !== 1) return 'stale';

  const changed = !previous || previous.important !== c.important || previous.urgent !== c.urgent ||
    previous.quadrant !== c.quadrant || previous.state !== c.state;
  if (changed) {
    // Visible change record (Blueprint 4.5). Retention/bounding belongs to DC-011.
    await client.query(
      'INSERT INTO classification_history(owner_id, task_id, snapshot) VALUES ($1, $2, $3::jsonb)',
      [owner, c.task_id, JSON.stringify({
        previous: previous ? { important: previous.important, urgent: previous.urgent, quadrant: previous.quadrant, state: previous.state } : null,
        current: {
          important: c.important, urgent: c.urgent, quadrant: c.quadrant, state: c.state, source: c.source,
          reason_codes: c.reason_codes, policy_version: c.policy_version, model_id: c.model_id, classified_at: c.classified_at,
        },
      })]);
  }
  return 'saved';
}

/**
 * Wire the service's ports to PostgreSQL. Each port runs in its own short,
 * owner-scoped transaction; the provider call happens between them.
 */
export function createClassificationPorts(
  db: Transactor,
  rest: Pick<ClassificationServiceDeps, 'extractEvidence' | 'now'> & Partial<Pick<ClassificationServiceDeps, 'config' | 'getAvailabilitySnapshot'>>,
): ClassificationServiceDeps {
  const tx = <T>(run: (client: Client) => Promise<T>): Promise<T> => {
    if (!db.transaction) throw new Error('Data service is unavailable.');
    return db.transaction(run);
  };
  const ports: ClassificationServiceDeps = {
    loadTask: (owner, id) => tx((c) => readTaskForClassification(c, owner, id)),
    loadProfile: (owner) => tx((c) => readProfileContext(c, owner)),
    loadClassificationState: (owner, id) => tx((c) => readClassificationState(c, owner, id)),
    extractEvidence: rest.extractEvidence,
    getAvailabilitySnapshot: rest.getAvailabilitySnapshot ?? ((owner, from, to) => tx((c) => readAvailabilitySnapshot(c, owner, from, to))),
    getReservedBlocks: (owner, from, to) => tx((c) => readReservedBlocks(c, owner, from, to)),
    saveClassification: (owner, classification, version, availabilityVersion) =>
      tx((c) => saveClassification(c, owner, classification, version, availabilityVersion)),
    now: rest.now,
  };
  if (rest.config) ports.config = rest.config;
  return ports;
}
