/**
 * DC-021: POST /api/v1/commands/interpret (DC-002 operation `interpretCommand`).
 *
 *   1. identity (DC-003 hook)                         -> 401
 *   2. commands enabled on this server                -> else 503 PROVIDER_UNAVAILABLE
 *   3. owner funded for AI commands (Free has none)   -> else 429 QUOTA_EXHAUSTED, before anything is read
 *   4. body matches CommandInterpret                  -> else 422 VALIDATION_ERROR
 *   5. one interpretation in flight, and at most COMMANDS_PER_MINUTE a minute and (DC-029) COMMANDS_PER_DAY a day,
 *      per owner -> else 429 RATE_LIMITED (+ Retry-After for the rolling limits)
 *   6. read-only snapshot: profile time zone, schedule version, own tasks and blocks
 *   7. interpreter call (20 s, no tools; DC-029: one retry of a transient failure inside the same 20 s) -> timeout/failure 503
 *   8. strict output check, deterministic resolution (resolve.ts), insert ONE draft row
 * The server's profile time zone and clock decide every instant (the model only copies date words);
 * timezone_hint is only a hint. The only rows written: one command_drafts row, and the owner's empty
 * user_profiles row if it does not exist yet (the same lazy creation every DC-007/DC-008 route does;
 * command_drafts references it).
 * Nothing here creates, edits, completes, schedules or plans anything (DC-022 confirms drafts).
 */
import type { FastifyInstance } from 'fastify';
import { Ajv2020 } from 'ajv/dist/2020.js';
import formats from 'ajv-formats';
// @ts-expect-error DC-002 publishes its validator as an untyped ES module.
import { createValidator } from '@plan-pal/contracts/validation';
import type { DatabaseDependency } from '../../database.js';
import { DomainError } from '../domain/http.js';
import { requireIdentity } from '../identity/boundary.js';
import { parseInterpretation } from './intent-schema.js';
import { buildInstructions } from './prompt.js';
import type { InterpreterProvider } from './provider.js';
import { resolveDraft, type DraftCore } from './resolve.js';
import { insertDraft, loadCommandContext } from './store.js';
import { LIMITS, OwnerThrottle, withBoundedRetry } from '../../security/limits.js';

export const INTERPRET_TIMEOUT_MS = 20_000;
/** At most this many interpretations per owner per rolling minute (per API instance, in memory). */
export const COMMANDS_PER_MINUTE = LIMITS.commandsPerMinute;
const MAX_OUTPUT_TOKENS = 800;

export interface CommandOptions {
  provider: InterpreterProvider;
  model: string;
  allowedOwners: ReadonlySet<string>;
  timeoutMs?: number;
  now?: () => number;
  /** Override for tests; defaults to COMMANDS_PER_MINUTE. */
  perMinute?: number;
  /** DC-029 rolling 24 h limit per owner; defaults to LIMITS.commandsPerDay. */
  perDay?: number;
}

const validator = createValidator(Ajv2020, formats) as {
  request(op: string, input: unknown): { valid: boolean };
  response(op: string, status: number, body: unknown): { valid: boolean };
};
const unavailable = (message: string) => new DomainError(503, 'PROVIDER_UNAVAILABLE', message);
const NOT_UNDERSTOOD: DraftCore = {
  intent: null, payload: null, candidates: [], diagnostics: { rejected_model_task_id: false },
  clarification_questions: [{ id: 'intent', question: "I couldn't understand that. Try saying it another way, for example \"Add buy milk tomorrow\"." }],
};

export function registerCommands(app: FastifyInstance, database: DatabaseDependency, options: CommandOptions | undefined) {
  const inFlight = new Set<string>();
  // Rolling one-minute and 24-hour windows per owner (DC-029 OwnerThrottle: bounded memory).
  // Only requests that reach the provider step are counted.
  const perMinute = options?.perMinute ?? COMMANDS_PER_MINUTE;
  const throttle = new OwnerThrottle({ perMinute, perDay: Math.max(perMinute, options?.perDay ?? LIMITS.commandsPerDay) });
  app.post('/api/v1/commands/interpret', async (request, reply) => {
    const owner = requireIdentity(request).ownerId.toLowerCase();
    if (!options) throw unavailable('Commands are not available right now. You can still add and plan tasks yourself.');
    if (!options.allowedOwners.has(owner)) throw new DomainError(429, 'QUOTA_EXHAUSTED', 'Typed and spoken commands are part of paid plans. You can add and plan tasks yourself for free.');
    if (!validator.request('interpretCommand', { body: request.body }).valid) throw new DomainError(422, 'VALIDATION_ERROR', 'Send the command as text of 1 to 2000 characters.');
    const text = (request.body as { text: string }).text.trim();
    if (!text) throw new DomainError(422, 'VALIDATION_ERROR', 'Send the command as text of 1 to 2000 characters.');
    if (!database.transaction) throw unavailable('Data service is unavailable.');
    if (inFlight.has(owner)) throw new DomainError(429, 'RATE_LIMITED', 'A command is already being interpreted. Wait for it to finish.');
    const admitted = throttle.take(owner, options.now?.() ?? Date.now());
    if (!admitted.ok) {
      void reply.header('Retry-After', String(admitted.retryAfterSeconds));
      throw new DomainError(429, 'RATE_LIMITED', admitted.window === 'minute'
        ? 'Too many commands in the last minute. Wait a moment and try again.'
        : 'You have reached the daily limit for commands. You can still add and plan tasks yourself.');
    }
    inFlight.add(owner);
    try {
      const context = await database.transaction((client) => loadCommandContext(client, owner));
      const now = options.now?.() ?? Date.now();
      const outcome = await withBoundedRetry((timeoutMs) => options.provider.interpret({
        model: options.model,
        instructions: buildInstructions(), // no date or time: the model copies date words, the server resolves them
        input: text,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        timeoutMs,
      }), { timeoutMs: options.timeoutMs ?? INTERPRET_TIMEOUT_MS });
      if (outcome.kind === 'timeout') throw unavailable('Interpreting the command took too long. Nothing was changed. Try again.');
      if (outcome.kind === 'error') throw unavailable('Commands are unavailable right now. Nothing was changed. Try again.');
      const interpretation = outcome.kind === 'output' ? parseInterpretation(outcome.text) : null;
      const core = interpretation ? resolveDraft(interpretation, { now, timezone: context.timezone, scheduleVersion: context.scheduleVersion, tasks: context.tasks, text }) : NOT_UNDERSTOOD;
      const draft = await database.transaction((client) => insertDraft(client, owner, core));
      if (!validator.response('interpretCommand', 200, draft).valid) throw new Error('Invalid command draft.');
      return reply.code(200).send(draft);
    } finally {
      inFlight.delete(owner);
    }
  });
}
