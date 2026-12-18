/** DC-045: DC-002 operations classifyTask (202), getJob and cancelJob. */
import type { FastifyInstance } from 'fastify';
import type { DatabaseDependency } from '../../database.js';
import { checkVersion, DomainError, lockProfile, missing, route, type Client } from '../domain/http.js';
import { refusalFor, type Refusal } from './admission.js';
import type { ClassificationJobsConfig } from './config.js';
import { cancelJob, DEFAULT_QUEUE_LIMITS, enqueueClassification, JOB_COLUMNS, listHeldJobs, retryHeldJob, type QueueLimits } from './queue.js';

export type ClassificationJobsOptions = ClassificationJobsConfig & { limits?: QueueLimits };

const REFUSALS: Record<Refusal, () => DomainError> = {
  disabled: () => new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Automatic classification is not available right now. You can set the priority yourself.'),
  not_funded: () => new DomainError(429, 'QUOTA_EXHAUSTED', 'Automatic classification is part of paid plans. You can set the priority yourself for free.'),
  no_consent: () => new DomainError(422, 'CONSENT_REQUIRED', "Automatic classification sends this task's text and your goals to our AI provider. Turn on AI processing to use it, or set the priority yourself."),
  account_deletion: () => new DomainError(401, 'UNAUTHENTICATED', 'Your session is invalid or expired.'),
};

/** Called inside the task's own transaction after its text is created or changed. Never fails the save. */
export function autoClassify(options: ClassificationJobsOptions | undefined) {
  return async (client: Client, owner: string, taskId: string) => {
    if (await refusalFor(client, owner, options)) return;
    const { rows } = await client.query<{ source_version: number; context_version: number; open: boolean; locked: boolean }>(`
      SELECT t.version::float8 AS source_version, p.context_version::float8 AS context_version, t.status='open' AS open,
        COALESCE(c.important_lock AND c.urgent_lock, false) AS locked
      FROM tasks t JOIN user_profiles p ON p.owner_id=t.owner_id
      LEFT JOIN classifications c ON c.owner_id=t.owner_id AND c.task_id=t.id
      WHERE t.owner_id=$1 AND t.id=$2`, [owner, taskId]);
    const task = rows[0];
    if (!task?.open || task.locked) return;
    await enqueueClassification(client, owner, taskId, task.source_version, task.context_version, options?.limits ?? DEFAULT_QUEUE_LIMITS);
  };
}
export type AutoClassify = ReturnType<typeof autoClassify>;

const jobSelect = `SELECT to_jsonb(item) AS value FROM (
  SELECT ${JOB_COLUMNS}
  FROM jobs WHERE owner_id=$1 AND id=$2) item`;

async function readJob(client: Client, owner: string, id: string) {
  const { rows } = await client.query(jobSelect, [owner, id]);
  if (!rows[0]) throw missing();
  return rows[0].value;
}

export function registerJobs(app: FastifyInstance, db: DatabaseDependency, options: ClassificationJobsOptions | undefined) {
  route(app, db, 'POST', '/tasks/:id/classify', 'classifyTask', 202, async (client, owner, request) => {
    const { id } = request.params as { id: string };
    const profile = await lockProfile(client, owner);
    const task = (await client.query<{ version: string }>(
      'SELECT version::text AS version FROM tasks WHERE owner_id=$1 AND id=$2 FOR UPDATE', [owner, id])).rows[0];
    if (!task) throw missing();
    checkVersion(task.version, (request.body as { expected_version: number }).expected_version);
    const refusal = await refusalFor(client, owner, options);
    if (refusal) throw REFUSALS[refusal]();
    await client.query(
      'INSERT INTO classifications(task_id,owner_id,context_version) VALUES ($1,$2,$3) ON CONFLICT (task_id) DO NOTHING',
      [id, owner, profile.context_version]);
    const queued = await enqueueClassification(client, owner, id, Number(task.version), Number(profile.context_version),
      options?.limits ?? DEFAULT_QUEUE_LIMITS);
    if (queued.outcome === 'full') throw new DomainError(429, 'RATE_LIMITED', 'Too many tasks are waiting to be classified. Try again in a few minutes.');
    return { job_id: queued.id, status_url: '/api/v1/jobs/' + queued.id };
  });
  // Reading and cancelling stay available when classification is switched off.
  route(app, db, 'GET', '/jobs/:id', 'getJob', 200, async (client, owner, request) =>
    readJob(client, owner, (request.params as { id: string }).id));
  route(app, db, 'DELETE', '/jobs/:id', 'cancelJob', 200, async (client, owner, request) => {
    const { id } = request.params as { id: string };
    await lockProfile(client, owner);
    await readJob(client, owner, id);
    await cancelJob(client, owner, id);
    return readJob(client, owner, id);
  });
  // DC-048: the review queue holds classification jobs stopped by the owner's usage quota.
  route(app, db, 'GET', '/jobs/review', 'listReviewJobs', 200, async (client, owner) => ({
    items: await listHeldJobs(client, owner),
  }));
  route(app, db, 'POST', '/jobs/:id/retry', 'retryJob', 200, async (client, owner, request) => {
    const { id } = request.params as { id: string };
    await lockProfile(client, owner);
    await readJob(client, owner, id);
    const outcome = await retryHeldJob(client, owner, id, options?.limits ?? DEFAULT_QUEUE_LIMITS);
    if (outcome === 'not_held') throw new DomainError(409, 'VERSION_CONFLICT', 'This job is no longer waiting for review.');
    if (outcome === 'active') throw new DomainError(409, 'VERSION_CONFLICT', 'Classification is already queued for this task.');
    if (outcome === 'full') throw new DomainError(429, 'RATE_LIMITED', 'Too many tasks are waiting to be classified. Try again in a few minutes.');
    const refusal = await refusalFor(client, owner, options);
    if (refusal) throw REFUSALS[refusal]();
    return readJob(client, owner, id);
  });
}
