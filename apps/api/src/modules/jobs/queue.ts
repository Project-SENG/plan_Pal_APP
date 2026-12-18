/**
 * DC-045: the PostgreSQL job queue. At-least-once delivery, exactly one accepted
 * result: a worker may only write while it holds the job's current lease token.
 *
 * Lock order everywhere: user_profiles -> jobs -> tasks/classifications.
 */
import type { Client } from '../domain/http.js';
import { currentTraceId } from '../../observability/trace.js';

export const KIND = 'classification';
/** Columns of a job as the API returns it (no lease token). */
export const JOB_COLUMNS = 'id, owner_id, version, kind, state, source_version, context_version, attempt, max_attempts, result, error, created_at, updated_at';

export type QueueLimits = Readonly<{
  maxAttempts: number;
  /** Active (queued or running) jobs one owner may have. */
  perOwner: number;
  /** Queued jobs across all owners; beyond this new work is refused. */
  total: number;
}>;
export const DEFAULT_QUEUE_LIMITS: QueueLimits = { maxAttempts: 5, perOwner: 50, total: 10_000 };
export const RETENTION_DAYS = 30;

/** 30 s, 2 min, 8 min, then 15 min; half of each delay is random so retries spread out. */
export function retryDelayMs(attempt: number, random: () => number = Math.random) {
  const full = Math.min(15 * 60_000, 30_000 * 4 ** (Math.max(1, attempt) - 1));
  return Math.round(full / 2 + (full / 2) * random());
}

/** Locks without creating: a deleted account must not come back because of a job. */
export async function lockExisting(client: Client, owner: string) {
  return Boolean((await client.query('SELECT 1 FROM user_profiles WHERE owner_id=$1 FOR UPDATE', [owner])).rows[0]);
}

/** Shows "pending" only where there is no result to lose. */
async function markPending(client: Client, owner: string, taskId: string) {
  await client.query(`
    UPDATE classifications SET state='pending', explanation='', reason_codes='{}'
    WHERE owner_id=$1 AND task_id=$2 AND quadrant IS NULL AND state IN ('manual_required','failed')`, [owner, taskId]);
}

/** A job that ends without a result must not leave the task spinning. */
export async function settlePending(client: Client, owner: string, taskId: string, to: 'manual_required' | 'failed') {
  if (to === 'manual_required') {
    await client.query(`
      UPDATE classifications SET state='manual_required', source=NULL, explanation='', reason_codes='{}'
      WHERE owner_id=$1 AND task_id=$2 AND state='pending'`, [owner, taskId]);
    return;
  }
  await client.query(`
    UPDATE classifications SET state='failed', reason_codes='{state.failed}',
      explanation='Automatic classification could not be completed. Your task is saved; try again or set the priority manually.'
    WHERE owner_id=$1 AND task_id=$2 AND state='pending'`, [owner, taskId]);
}

export type Enqueued = { outcome: 'queued' | 'existing'; id: string } | { outcome: 'full' };

/**
 * Add a classification job inside the caller's transaction (the profile row is
 * locked by the caller). An active job for the same task and versions is reused;
 * one for older versions is cancelled and replaced.
 */
export async function enqueueClassification(
  client: Client, owner: string, taskId: string, sourceVersion: number, contextVersion: number,
  limits: QueueLimits = DEFAULT_QUEUE_LIMITS,
): Promise<Enqueued> {
  const active = (await client.query<{ id: string; source_version: number; context_version: number }>(`
    SELECT id, source_version::float8 AS source_version, context_version::float8 AS context_version FROM jobs
    WHERE owner_id=$1 AND kind=$2 AND task_id=$3 AND state IN ('queued','running') FOR UPDATE`, [owner, KIND, taskId])).rows[0];
  if (active && active.source_version === sourceVersion && active.context_version === contextVersion) {
    return { outcome: 'existing', id: active.id };
  }
  if (active) await cancelRows(client, owner, active.id);
  if (!await hasRoom(client, owner, limits, taskId)) return { outcome: 'full' };
  // A job held for review belongs to an older attempt; the new job replaces it.
  await client.query(`
    UPDATE jobs SET state='cancelled', error=NULL, lease_token=NULL, lease_expires_at=NULL, version=version+1, updated_at=now()
    WHERE owner_id=$1 AND kind=$2 AND task_id=$3 AND state='held'`, [owner, KIND, taskId]);
  const { rows } = await client.query<{ id: string }>(`
    INSERT INTO jobs(owner_id, kind, state, task_id, source_version, context_version, max_attempts, trace_id)
    VALUES ($1,$2,'queued',$3,$4,$5,$6,$7) RETURNING id`, [owner, KIND, taskId, sourceVersion, contextVersion, limits.maxAttempts, currentTraceId()]);
  await markPending(client, owner, taskId);
  return { outcome: 'queued', id: rows[0]!.id };
}

/**
 * Room for one more active job. Held jobs count against the owner too, so they cannot
 * pile up past the limit. The task's own held job is left out: it is being replaced or retried.
 */
async function hasRoom(client: Client, owner: string, limits: QueueLimits, taskId: string) {
  const counts = (await client.query<{ own: number; total: number }>(`
    SELECT (SELECT count(*)::int FROM jobs WHERE owner_id=$1 AND state IN ('queued','running','held')
      AND NOT (state='held' AND task_id=$3)) AS own,
      (SELECT count(*)::int FROM (SELECT 1 FROM jobs WHERE kind=$2 AND state='queued' LIMIT $4) q) AS total`,
  [owner, KIND, taskId, limits.total])).rows[0]!;
  return counts.own < limits.perOwner && counts.total < limits.total;
}

async function cancelRows(client: Client, owner: string, id: string) {
  return client.query<{ task_id: string | null }>(`
    UPDATE jobs SET state='cancelled', error=NULL, lease_token=NULL, lease_expires_at=NULL, version=version+1, updated_at=now()
    WHERE owner_id=$1 AND id=$2 AND state IN ('queued','running','held') RETURNING task_id`, [owner, id]);
}

/** Cancel if still active or held for review (dismissing it); a finished job is returned unchanged by the caller. */
export async function cancelJob(client: Client, owner: string, id: string) {
  const taskId = (await cancelRows(client, owner, id)).rows[0]?.task_id;
  if (!taskId) return;
  // Another job for the same task may still be working on it; the task is not settled then.
  const live = (await client.query(`
    SELECT 1 FROM jobs WHERE owner_id=$1 AND kind=$2 AND task_id=$3 AND state IN ('queued','running')`, [owner, KIND, taskId])).rows[0];
  if (!live) await settlePending(client, owner, taskId, 'manual_required');
}

/** DC-048: the owner's usage quota is used up. The job waits in the review queue; it is not retried by itself. */
export async function holdJob(client: Client, lease: Lease, message: string) {
  const error = { error: { code: 'QUOTA_EXHAUSTED', message, requestId: lease.id } };
  const done = await client.query(`
    UPDATE jobs SET state='held', error=$3::jsonb, lease_token=NULL, lease_expires_at=NULL, version=version+1, updated_at=now()
    WHERE id=$1 AND lease_token=$2 AND state='running'`, [lease.id, lease.token, JSON.stringify(error)]);
  if (done.rowCount) await settlePending(client, lease.owner_id, lease.task_id, 'manual_required');
  return Boolean(done.rowCount);
}

export const REVIEW_LIMIT = 50;

/** Held jobs for one owner, newest first, with the task title so each row can be recognised. */
export async function listHeldJobs(client: Client, owner: string) {
  const rows = (await client.query<{ value: unknown }>(`
    SELECT to_jsonb(item) AS value FROM (SELECT ${JOB_COLUMNS},
      (SELECT t.title FROM tasks t WHERE t.owner_id=jobs.owner_id AND t.id=jobs.task_id) AS task_title
    FROM jobs WHERE owner_id=$1 AND state='held' ORDER BY updated_at DESC, id LIMIT ${REVIEW_LIMIT + 1}) item`, [owner])).rows.map(row => row.value);
  return { items: rows.slice(0, REVIEW_LIMIT), truncated: rows.length > REVIEW_LIMIT };
}

export type RetryOutcome = 'queued' | 'not_held' | 'active' | 'full';

/** Return a held job to the queue. The owner's profile lock is taken by the caller. */
export async function retryHeldJob(client: Client, owner: string, id: string, limits: QueueLimits = DEFAULT_QUEUE_LIMITS): Promise<RetryOutcome> {
  const job = (await client.query<{ task_id: string | null }>(`
    SELECT task_id FROM jobs WHERE owner_id=$1 AND id=$2 AND state='held' FOR UPDATE`, [owner, id])).rows[0];
  if (!job?.task_id) return 'not_held';
  const busy = (await client.query(`
    SELECT 1 FROM jobs WHERE owner_id=$1 AND kind=$2 AND task_id=$3 AND state IN ('queued','running')`, [owner, KIND, job.task_id])).rows[0];
  if (busy) return 'active';
  if (!await hasRoom(client, owner, limits, job.task_id)) return 'full';
  await client.query(`
    UPDATE jobs SET state='queued', attempt=0, error=NULL, available_at=now(), lease_token=NULL, lease_expires_at=NULL,
      version=version+1, updated_at=now()
    WHERE id=$1`, [id]);
  await markPending(client, owner, job.task_id);
  return 'queued';
}

export type Lease = { id: string; owner_id: string; task_id: string; attempt: number; max_attempts: number; token: string; trace_id?: string | null };

/** End a held job as failed (the dead-letter state: kept and visible, never retried). */
export async function failJob(client: Client, lease: Lease, code: 'PROVIDER_UNAVAILABLE' | 'VALIDATION_ERROR' | 'INTERNAL_ERROR', message: string) {
  const error = { error: { code, message, requestId: lease.id } };
  const done = await client.query(`
    UPDATE jobs SET state='failed', error=$3::jsonb, lease_token=NULL, lease_expires_at=NULL, version=version+1, updated_at=now()
    WHERE id=$1 AND lease_token=$2 AND state='running'`, [lease.id, lease.token, JSON.stringify(error)]);
  if (done.rowCount) await settlePending(client, lease.owner_id, lease.task_id, 'failed');
  return Boolean(done.rowCount);
}

export async function requeueJob(client: Client, lease: Lease, delayMs: number) {
  const done = await client.query(`
    UPDATE jobs SET state='queued', available_at=now() + make_interval(secs => $3), lease_token=NULL, lease_expires_at=NULL,
      version=version+1, updated_at=now()
    WHERE id=$1 AND lease_token=$2 AND state='running'`, [lease.id, lease.token, delayMs / 1000]);
  return Boolean(done.rowCount);
}

/**
 * Jobs whose worker stopped responding go back to the queue, or are failed when
 * their attempts are used up. One job per transaction, profile lock first.
 */
export async function reapExpired(transaction: <T>(run: (client: Client) => Promise<T>) => Promise<T>, limit = 100) {
  const expired = await transaction(async (client) => (await client.query<{ id: string; owner_id: string }>(
    "SELECT id, owner_id FROM jobs WHERE state='running' AND lease_expires_at <= now() ORDER BY lease_expires_at LIMIT $1",
    [limit])).rows);
  for (const job of expired) {
    await transaction(async (client) => {
      if (!await lockExisting(client, job.owner_id)) return;
      const row = (await client.query<Lease>(`
        SELECT id, owner_id, task_id, attempt, max_attempts, lease_token AS token FROM jobs
        WHERE id=$1 AND state='running' AND lease_expires_at <= now() FOR UPDATE`, [job.id])).rows[0];
      if (!row) return;
      if (row.attempt >= row.max_attempts) await failJob(client, row, 'INTERNAL_ERROR', 'Automatic classification stopped before finishing.');
      else await requeueJob(client, row, 0);
    });
  }
  return expired.length;
}

/**
 * A task must not keep saying "pending" after its job was cancelled elsewhere
 * (for example consent revocation cancelling queued jobs directly).
 */
export async function settleOrphans(client: Client) {
  await client.query(`
    UPDATE classifications c SET state='manual_required', source=NULL, explanation=''
    WHERE c.state='pending' AND c.quadrant IS NULL AND c.reason_codes='{}'
      AND EXISTS (SELECT 1 FROM jobs j WHERE j.owner_id=c.owner_id AND j.task_id=c.task_id AND j.kind=$1 AND j.state='cancelled')
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.owner_id=c.owner_id AND j.task_id=c.task_id AND j.kind=$1 AND j.state IN ('queued','running'))`, [KIND]);
}

/**
 * Take the next job. Tenant fairness: the owner with the fewest running jobs
 * goes first, then the owner served longest ago, so one owner's backlog cannot
 * hold back the others. Claims are serialized; each takes a few milliseconds.
 */
export async function claimJob(client: Client, leaseMs: number, perOwnerRunning = 1): Promise<Lease | null> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('planpal_job_claim'))");
  const next = (await client.query<{ id: string }>(`
    SELECT j.id FROM jobs j
    LEFT JOIN (SELECT owner_id, count(*) AS n FROM jobs WHERE state='running' GROUP BY owner_id) r ON r.owner_id=j.owner_id
    WHERE j.kind=$1 AND j.state='queued' AND j.available_at <= now() AND j.task_id IS NOT NULL AND COALESCE(r.n,0) < $2
    ORDER BY COALESCE(r.n,0), (SELECT max(s.started_at) FROM jobs s WHERE s.owner_id=j.owner_id) NULLS FIRST,
      j.available_at, j.created_at, j.id
    LIMIT 1 FOR UPDATE OF j SKIP LOCKED`, [KIND, perOwnerRunning])).rows[0];
  if (!next) return null;
  const { rows } = await client.query<Lease>(`
    UPDATE jobs SET state='running', attempt=attempt+1, started_at=clock_timestamp(), lease_token=gen_random_uuid(),
      lease_expires_at=now() + make_interval(secs => $2), version=version+1, updated_at=now()
    WHERE id=$1 RETURNING id, owner_id, task_id, attempt, max_attempts, lease_token AS token, trace_id`, [next.id, leaseMs / 1000]);
  return rows[0]!;
}

/** Finished jobs are kept for the retention window, then removed. */
export async function purgeFinished(client: Client, days = RETENTION_DAYS) {
  const { rowCount } = await client.query(`
    DELETE FROM jobs WHERE state IN ('succeeded','failed','cancelled') AND updated_at < now() - make_interval(days => $1)`, [days]);
  return rowCount ?? 0;
}
