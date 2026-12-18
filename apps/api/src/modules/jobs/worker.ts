/**
 * DC-045: run one leased classification job.
 *
 *   claim -> check again (account, funding, consent, task) -> provider call with
 *   no transaction open -> accept the result only if the lease is still held and
 *   nothing it was computed from has changed, in one transaction.
 *
 * A crash at any point leaves a lease that expires; the job is then retried.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseDependency } from '../../database.js';
import { logError, logEvent } from '../../observability/log.js';
import { runWithTrace } from '../../observability/trace.js';
import type { AdapterResult, ClassifyInput } from '../classification/types.js';
import { classifyTask } from '../classification/policy-service.js';
import { createClassificationPorts, saveClassification } from '../domain/classifications.js';
import { normalizeDates, validator, type Client } from '../domain/http.js';
import type { UsageGovernor } from '../usage/governor.js';
import { refusalFor } from './admission.js';
import type { ClassificationJobsConfig } from './config.js';
import {
  cancelJob, claimJob, failJob, holdJob, lockExisting, purgeFinished, reapExpired, requeueJob, retryDelayMs, settleOrphans, type Lease,
} from './queue.js';

export type WorkerDeps = {
  database: DatabaseDependency;
  config: ClassificationJobsConfig;
  extractEvidence: (input: ClassifyInput) => Promise<AdapterResult>;
  /** Must be longer than the provider timeout. */
  leaseMs?: number;
  now?: () => Date;
  random?: () => number;
  /**
   * DC-048: shared quotas, metering and provider protection. Checked right before every provider call.
   * Over the owner's quota the job is held for review (retried only on request); while the system is
   * over capacity or protection is on, the job is queued again with the normal bounded back-off.
   */
  usage?: UsageGovernor;
  /** Model id recorded with the usage (a label, never content). */
  model?: string;
};

/** Upper-bound token estimates for one classification call (assumption: the provider's usage is not exposed by the adapter). */
export const CLASSIFICATION_TOKEN_ESTIMATE = { input: 3_000, output: 1_500 } as const;

export type JobOutcome = 'succeeded' | 'failed' | 'retry' | 'cancelled' | 'superseded' | 'held';

class Retry extends Error {}
class NotAllowed extends Error {}
class QuotaHeld extends Error {}
class LeaseLost extends Error {}

function transactor(database: DatabaseDependency) {
  return <T>(run: (client: Client) => Promise<T>): Promise<T> => {
    if (!database.transaction) throw new Error('Data service is unavailable.');
    return database.transaction(run);
  };
}

/** Locks the profile, then the job, and confirms this worker still owns it. */
async function holdLease(client: Client, lease: Lease) {
  if (!await lockExisting(client, lease.owner_id)) throw new LeaseLost();
  const { rows } = await client.query(
    "SELECT 1 FROM jobs WHERE id=$1 AND lease_token=$2 AND state='running' FOR UPDATE", [lease.id, lease.token]);
  if (!rows[0]) throw new LeaseLost();
}

/** Cancels the job if it may no longer run. Records the versions it is about to read. */
async function begin(client: Client, deps: WorkerDeps, lease: Lease) {
  await holdLease(client, lease);
  const task = (await client.query<{ open: boolean }>(
    "SELECT status='open' AS open FROM tasks WHERE owner_id=$1 AND id=$2", [lease.owner_id, lease.task_id])).rows[0];
  if (!task?.open || await refusalFor(client, lease.owner_id, deps.config)) {
    await cancelJob(client, lease.owner_id, lease.id);
    return false;
  }
  await client.query(`
    UPDATE jobs SET source_version=(SELECT version FROM tasks WHERE owner_id=$2 AND id=$3),
      context_version=(SELECT context_version FROM user_profiles WHERE owner_id=$2) WHERE id=$1`,
  [lease.id, lease.owner_id, lease.task_id]);
  return true;
}

/** Runs one leased job under the trace ID of the request that queued it. */
export function runJob(deps: WorkerDeps, lease: Lease): Promise<JobOutcome> {
  return runWithTrace(lease.trace_id ?? randomUUID(), async () => {
    const started = performance.now();
    const outcome = await execute(deps, lease);
    logEvent('job', { job_id: lease.id, outcome, attempt: lease.attempt }, [
      { name: 'JobsFinished', value: 1, unit: 'Count' },
      { name: 'JobDuration', value: Math.round(performance.now() - started), unit: 'Milliseconds' },
    ]);
    return outcome;
  });
}

async function execute(deps: WorkerDeps, lease: Lease): Promise<JobOutcome> {
  const tx = transactor(deps.database);
  const retry = (): Promise<JobOutcome> => tx(async (client) => {
    await holdLease(client, lease);
    if (lease.attempt >= lease.max_attempts) {
      await failJob(client, lease, 'PROVIDER_UNAVAILABLE', 'Automatic classification is unavailable. Try again later or set the priority yourself.');
      return 'failed';
    }
    await requeueJob(client, lease, retryDelayMs(lease.attempt, deps.random));
    return 'retry';
  });

  try {
    if (!await tx((client) => begin(client, deps, lease))) return 'cancelled';
    let outcome: JobOutcome = 'superseded';
    const ports = createClassificationPorts(deps.database, {
      now: deps.now ?? (() => new Date()),
      extractEvidence: async (input) => {
        // Immediately before anything is sent: consent may have been revoked, or the job cancelled.
        await tx(async (client) => {
          await holdLease(client, lease);
          if (await refusalFor(client, lease.owner_id, deps.config)) throw new NotAllowed();
        });
        const reserved = deps.usage ? await deps.usage.reserve({
          owner: lease.owner_id, feature: 'classification', model: deps.model ?? 'unknown',
          inputTokens: CLASSIFICATION_TOKEN_ESTIMATE.input, outputTokens: CLASSIFICATION_TOKEN_ESTIMATE.output,
        }) : null;
        if (reserved && !reserved.ok) throw reserved.refusal.scope === 'owner' ? new QuotaHeld() : new Retry();
        // Every reserved call is settled exactly once, whether the provider answers or throws (the estimate stays visible).
        let result: AdapterResult;
        try { result = await deps.extractEvidence(input); }
        finally { if (reserved?.ok) await deps.usage!.settle(reserved.ticket, null); }
        if (!('evidence' in result) && result.error.retryable && lease.attempt < lease.max_attempts) throw new Retry();
        return result;
      },
    });
    ports.saveClassification = (owner, classification, version, availabilityVersion, inputs) => tx(async (client) => {
      await holdLease(client, lease);
      if (await refusalFor(client, owner, deps.config)) {
        await cancelJob(client, owner, lease.id);
        outcome = 'cancelled';
        return 'saved';
      }
      if (classification.state === 'failed') {
        // Never replace an existing priority with a failure.
        const current = (await client.query<{ quadrant: string | null; version: string; context_version: string }>(`
          SELECT c.quadrant, t.version::text AS version, p.context_version::text AS context_version FROM tasks t
          JOIN user_profiles p ON p.owner_id=t.owner_id JOIN classifications c ON c.owner_id=t.owner_id AND c.task_id=t.id
          WHERE t.owner_id=$1 AND t.id=$2 FOR UPDATE OF t, c`, [owner, lease.task_id])).rows[0];
        if (!current || Number(current.version) !== version || Number(current.context_version) !== classification.context_version) return 'stale';
        if (!current.quadrant) await saveClassification(client, owner, classification, version, availabilityVersion, inputs);
        await failJob(client, lease, 'PROVIDER_UNAVAILABLE', classification.explanation);
        outcome = 'failed';
        return 'saved';
      }
      const saved = await saveClassification(client, owner, classification, version, availabilityVersion, inputs);
      if (saved === 'stale') return 'stale';
      const value = normalizeDates((await client.query(
        "SELECT to_jsonb(c)-'owner_id' AS value FROM classifications c WHERE owner_id=$1 AND task_id=$2", [owner, lease.task_id])).rows[0].value);
      if (!validator.validate('Classification', value, { timezone: 'UTC' }).valid) throw new Error('Invalid classification result.');
      await client.query(`
        UPDATE jobs SET state='succeeded', result=$3::jsonb, lease_token=NULL, lease_expires_at=NULL, version=version+1, updated_at=now()
        WHERE id=$1 AND lease_token=$2`, [lease.id, lease.token, JSON.stringify({ kind: 'classification', value })]);
      outcome = 'succeeded';
      return 'saved';
    });

    const result = await classifyTask(ports, lease.owner_id, lease.task_id);
    if (result.outcome === 'not_found') {
      await tx(async (client) => { await holdLease(client, lease); await cancelJob(client, lease.owner_id, lease.id); });
      return 'cancelled';
    }
    if (result.outcome !== 'stale') return outcome;
    // Something changed while the provider was working: the result is dropped and the job runs again.
    return await tx(async (client) => {
      await holdLease(client, lease);
      if (lease.attempt >= lease.max_attempts) {
        await cancelJob(client, lease.owner_id, lease.id);
        return 'cancelled' as const;
      }
      await requeueJob(client, lease, 0);
      return 'superseded' as const;
    });
  } catch (error) {
    if (error instanceof LeaseLost) return 'superseded';
    try {
      if (error instanceof NotAllowed) {
        await tx(async (client) => { await holdLease(client, lease); await cancelJob(client, lease.owner_id, lease.id); });
        return 'cancelled';
      }
      if (error instanceof QuotaHeld) {
        await tx(async (client) => {
          await holdLease(client, lease);
          await holdJob(client, lease, 'Your automatic classification quota for today is used up. Retry it from the review queue or set the priority yourself.');
        });
        return 'held';
      }
      if (!(error instanceof Retry)) logError('job_error', error, { job_id: lease.id });
      return await retry();
    } catch (after) {
      if (after instanceof LeaseLost) return 'superseded';
      throw after; // the lease expires and the job is picked up again
    }
  }
}

/** Recover abandoned jobs, then claim and run at most one. Null when nothing is due. */
export async function runNext(deps: WorkerDeps): Promise<JobOutcome | null> {
  const tx = transactor(deps.database);
  await reapExpired(tx);
  const lease = await tx((client) => claimJob(client, deps.leaseMs ?? 60_000));
  return lease ? runJob(deps, lease) : null;
}

export function purge(database: DatabaseDependency) {
  return transactor(database)(async (client) => {
    await settleOrphans(client);
    return purgeFinished(client);
  });
}
