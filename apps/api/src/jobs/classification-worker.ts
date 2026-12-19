/**
 * DC-045 classification worker. Run one or more next to the API:
 *
 *   npm run jobs:classification:worker
 *
 * Needs DATABASE_URL, OPENAI_API_KEY, CLASSIFIER_MODEL and the same
 * CLASSIFICATION_ENABLED / CLASSIFICATION_ALLOWED_OWNERS as the API.
 * SIGTERM stops claiming and waits for the jobs in hand.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigurationError } from '../config.js';
import { PostgresDatabase } from '../database.js';
import { createAdapterFromEnv } from '../modules/classification/index.js';
import { databaseConsentGate } from '../modules/consent/consent.js';
import { DEFAULT_LIMITS } from '../modules/classification/adapter.js';
import { classificationJobsConfig } from '../modules/jobs/config.js';
import { every, samplePool } from '../observability/gauges.js';
import { configureLogging, installCrashReporter, logError } from '../observability/log.js';
import { observedFetch } from '../observability/provider.js';
import { purge, runNext } from '../modules/jobs/worker.js';
import { readUsageLimits, UsageGovernor } from '../modules/usage/governor.js';
import { PlanMeter, readPlanPolicy } from '../modules/usage/plan.js';

async function main() {
  configureLogging({ service: 'worker' });
  installCrashReporter();
  const url = process.env.DATABASE_URL;
  const config = classificationJobsConfig(process.env);
  const missing = [!url && 'DATABASE_URL', !config && 'CLASSIFICATION_ENABLED',
    !process.env.OPENAI_API_KEY && 'OPENAI_API_KEY', !process.env.CLASSIFIER_MODEL && 'CLASSIFIER_MODEL'].filter(Boolean) as string[];
  if (missing.length || !url || !config) throw new ConfigurationError(missing);
  const concurrency = Number(process.env.CLASSIFICATION_WORKER_CONCURRENCY ?? 2);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) throw new ConfigurationError(['CLASSIFICATION_WORKER_CONCURRENCY']);

  const database = new PostgresDatabase(url);
  const usage = new UsageGovernor(database, readUsageLimits(process.env), { plan: new PlanMeter(database, readPlanPolicy(process.env)) }); // DC-048 + DC-058: the same shared quotas and plan allowances as the API
  const extractEvidence = createAdapterFromEnv({ consent: databaseConsentGate(database) }, process.env, observedFetch('classification')); // DC-041: consent is read before every provider call
  const leaseMs = Number(process.env.CLASSIFIER_TIMEOUT_MS ?? DEFAULT_LIMITS.timeoutMs) + 40_000;
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const pause = (ms: number) => sleep(ms, undefined, { signal: stopping.signal }).catch(() => undefined);

  const slot = async () => {
    while (!stopping.signal.aborted) {
      try {
        const outcome = await runNext({ database, config, extractEvidence, leaseMs, usage, model: process.env.CLASSIFIER_MODEL ?? 'unknown' });
        if (outcome === null) await pause(1_000);
      } catch (error) {
        logError('queue_unavailable', error);
        await pause(5_000);
      }
    }
  };
  const cleanup = async () => {
    while (!stopping.signal.aborted) {
      await purge(database).catch(() => undefined);
      await pause(60_000);
    }
  };

  process.stdout.write('Classification worker started.\n');
  const stopHeartbeat = every(() => samplePool(database, [{ name: 'WorkerHeartbeat', value: 1, unit: 'Count' }]));
  try { await Promise.all([...Array.from({ length: concurrency }, slot), cleanup()]); }
  finally { stopHeartbeat(); await database.close(); }
}

void main().catch((error: unknown) => {
  process.stderr.write(error instanceof ConfigurationError ? `${error.message}\n` : 'Classification worker failed.\n');
  process.exitCode = 1;
});
