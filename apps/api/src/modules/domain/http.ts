import type pg from 'pg';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Ajv2020 } from 'ajv/dist/2020.js';
// @ts-expect-error DC-002 publishes its validator as an untyped ES module.
import { createValidator } from '@plan-pal/contracts/validation';
import formats from 'ajv-formats';
import type { DatabaseDependency } from '../../database.js';
import { requireIdentity } from '../identity/boundary.js';

export type Client = pg.PoolClient;
export class DomainError extends Error {
  /** `resetAt` (DC-058): when a quota renews; sent as the error envelope's optional `reset_at`. */
  constructor(readonly status: number, readonly code: string, message: string, readonly resetAt?: Date) { super(message); }
}
export const missing = () => new DomainError(404, 'NOT_FOUND', 'Resource not found.');
export const stale = () => new DomainError(409, 'VERSION_CONFLICT', 'Resource version has changed.');
export const invalid = () => new DomainError(422, 'VALIDATION_ERROR', 'Invalid request.');

export const validator = createValidator(Ajv2020, formats) as {
  validate(schema: string, value: unknown, context: { timezone: string }): { valid: boolean };
  request(operation: string, input: unknown, context?: { timezone: string }): { valid: boolean };
  response(operation: string, status: number, output: unknown): { valid: boolean };
};

/** Contract checks for handlers that cannot use route(), such as DC-040's public deletion paths. */
export const validRequest = (operation: string, input: unknown) => validator.request(operation, input).valid;
export const validResponse = (operation: string, status: number, output: unknown) => validator.response(operation, status, output).valid;

const dateFields = new Set(['created_at','updated_at','completed_at','due_at','archived_at','classified_at','start_at','end_at']);
export function normalizeDates(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeDates);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, dateFields.has(key) && typeof item === 'string' && !item.endsWith('Z')
      ? new Date(item).toISOString() : normalizeDates(item)]));
}

export function route(app: FastifyInstance, db: DatabaseDependency,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, operation: string, status: number,
  run: (client: Client, owner: string, request: FastifyRequest) => Promise<unknown>,
  context?: (client: Client, owner: string) => Promise<{ timezone: string }>,
) {
  app.route({ method, url: '/api/v1' + path, async handler(request, reply) {
    const query = { ...request.query as Record<string, unknown> };
    for (const name of ['limit', 'expected_version', 'expected_target_version', 'expected_schedule_version']) {
      const value = query[name];
      if (typeof value === 'string' && /^\d+$/.test(value)) query[name] = Number(value);
    }
    request.query = query;
    const input = { params: request.params, query, body: request.body };
    if (!context && !validator.request(operation, input).valid) throw invalid();
    if (!db.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
    const payload = await db.transaction(async client => {
      const owner = requireIdentity(request).ownerId;
      if (context && !validator.request(operation, input, await context(client,owner)).valid) throw invalid();
      const result = normalizeDates(await run(client, owner, request));
      if (!validator.response(operation, status, result).valid) throw new Error('Invalid domain response.');
      return result;
    });
    return reply.code(status).send(payload);
  } });
}

/**
 * Create the owner's profile row if it is missing. DC-031: the insert is attempted only when no
 * row exists. A plain INSERT ... ON CONFLICT DO NOTHING fires the BEFORE INSERT timezone trigger
 * (a pg_timezone_names scan, about 230 ms on the release test machine) on every request, even
 * though the row already exists. ON CONFLICT still covers two first requests racing.
 */
export const ENSURE_PROFILE = 'INSERT INTO user_profiles(owner_id) SELECT $1 WHERE NOT EXISTS (SELECT 1 FROM user_profiles WHERE owner_id=$1) ON CONFLICT DO NOTHING';

export async function lockProfile(client: Client, owner: string) {
  await client.query(ENSURE_PROFILE, [owner]);
  const { rows } = await client.query<{ version: string; context_version: string; schedule_version: string }>(
    'SELECT version, context_version, schedule_version FROM user_profiles WHERE owner_id=$1 FOR UPDATE', [owner]);
  return rows[0]!;
}

export function checkVersion(actual: string, expected: number) {
  if (!Number.isSafeInteger(expected)) throw invalid();
  if (BigInt(actual) !== BigInt(expected)) throw stale();
}
