/**
 * DC-021: POST /api/v1/commands/interpret (DC-002 operation `interpretCommand`).
 *
 *   1. identity (DC-003 hook)                         -> 401
 *   2. commands enabled on this server                -> else 503 PROVIDER_UNAVAILABLE
 *   3. owner funded for AI commands (Free has none)   -> else 429 QUOTA_EXHAUSTED, before anything is read
 *   3b. DC-041: the owner allows AI sharing (current notice) -> else 422 CONSENT_REQUIRED, before the body is checked
 *   4. body matches CommandInterpret                  -> else 422 VALIDATION_ERROR
 *   5. one interpretation in flight, and at most COMMANDS_PER_MINUTE a minute and (DC-029) COMMANDS_PER_DAY a day,
 *      per owner -> else 429 RATE_LIMITED (+ Retry-After for the rolling limits)
 *   6. read-only snapshot: profile time zone, schedule version, own tasks and blocks
 *   7. interpreter call (20 s, no tools; DC-029: one retry of a transient failure inside the same 20 s) -> timeout/failure 503
 *      DC-041: if consent was revoked while the call ran, the output is discarded and no draft is saved (422 CONSENT_REQUIRED)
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
import { admit, type UsageGovernor } from '../usage/governor.js';
import { mayUsePaidFeature } from '../entitlements/gate.js';
import { fundingOrganization } from '../usage/funding.js';
import type { EntitlementGate } from '../entitlements/service.js';
import { requireAiConsent, REVOKED_BEFORE_RETRY, REVOKED_BEFORE_SEND, REVOKED_DURING_REQUEST, type ConsentGate } from '../consent/consent.js';

export const INTERPRET_TIMEOUT_MS = 20_000;
/** At most this many interpretations per owner per rolling minute (per API instance, in memory). */
export const COMMANDS_PER_MINUTE = LIMITS.commandsPerMinute;
const MAX_OUTPUT_TOKENS = 800;

export interface CommandOptions {
  provider: InterpreterProvider;
  model: string;
  allowedOwners: ReadonlySet<string>;
  /** DC-056: verified subscriptions that also unlock commands (the allow-list still applies). */
  entitlements?: EntitlementGate;
  timeoutMs?: number;
  now?: () => number;
  /** Override for tests; defaults to COMMANDS_PER_MINUTE. */
  perMinute?: number;
  /** DC-029 rolling 24 h limit per owner; defaults to LIMITS.commandsPerDay. */
  perDay?: number;
  /** DC-048: shared (database) quotas, metering and provider protection. Absent: only the in-memory limits apply. */
  usage?: UsageGovernor;
}

const validator = createValidator(Ajv2020, formats) as {
  request(op: string, input: unknown): { valid: boolean };
  response(op: string, status: number, body: unknown): { valid: boolean };
};
const unavailable = (message: string) => new DomainError(503, 'PROVIDER_UNAVAILABLE', message);
export const COMMAND_CONSENT_MESSAGE = 'Command preview sends the text of your command to our AI provider. Turn on AI processing to use it, or add and plan tasks yourself.';
const NOT_UNDERSTOOD: DraftCore = {
  intent: null, payload: null, candidates: [], diagnostics: { rejected_model_task_id: false },
  clarification_questions: [{ id: 'intent', question: "I couldn't understand that. Try saying it another way, for example \"Add buy milk tomorrow\"." }],
};

export function registerCommands(app: FastifyInstance, database: DatabaseDependency, options: CommandOptions | undefined, consent: ConsentGate) {
  const inFlight = new Set<string>();
  // Rolling one-minute and 24-hour windows per owner (DC-029 OwnerThrottle: bounded memory).
  // Only requests that reach the provider step are counted.
  const perMinute = options?.perMinute ?? COMMANDS_PER_MINUTE;
  const throttle = new OwnerThrottle({ perMinute, perDay: Math.max(perMinute, options?.perDay ?? LIMITS.commandsPerDay) });
  app.post('/api/v1/commands/interpret', async (request, reply) => {
    const owner = requireIdentity(request).ownerId.toLowerCase();
    if (!options) throw unavailable('Commands are not available right now. You can still add and plan tasks yourself.');
    // DC-071: a call that names an organization is paid by that organization only; the reservation checks the seat and the caps. It skips the personal-plan gate.
    const funding = fundingOrganization((request.body as { funding_organization_id?: unknown } | null)?.funding_organization_id);
    if (funding === undefined && !await mayUsePaidFeature(options.allowedOwners, options.entitlements, owner, 'ai', options.usage?.plan)) throw new DomainError(429, 'QUOTA_EXHAUSTED', 'Typed and spoken commands are part of paid plans. You can add and plan tasks yourself for free.');
    await requireAiConsent(consent, owner, COMMAND_CONSENT_MESSAGE);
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
      let attempts = 0;
      const instructions = buildInstructions(); // no date or time: the model copies date words, the server resolves them
      const outcome = await withBoundedRetry(async (timeoutMs) => {
        // Consent is read right before EVERY provider attempt, a retry after a 503 included.
        attempts += 1;
        await requireAiConsent(consent, owner, attempts === 1 ? REVOKED_BEFORE_SEND : REVOKED_BEFORE_RETRY);
        // DC-048: one shared reservation per provider attempt, made right before the call. Over a limit: no call.
        const ticket = await admit(options.usage, reply, {
          owner, feature: 'command', model: options.model, funded: options.allowedOwners.has(owner), ...(funding !== undefined ? { organizationId: funding } : {}),
          inputTokens: Math.ceil((instructions.length + text.length) / 3), outputTokens: MAX_OUTPUT_TOKENS, // upper bound, from lengths only
        }, 'commands');
        // Settled exactly once: the provider's own counts on an answer, the reserved estimate when the call throws.
        let actual: Parameters<UsageGovernor['settle']>[1] = null;
        let delivered: boolean | 'unknown' = false; // DC-058: units are released (customer credit) unless the provider produced output; DC-065: a timeout keeps the money reserved
        try {
          const result = await options.provider.interpret({
            model: options.model,
            instructions,
            input: text,
            maxOutputTokens: MAX_OUTPUT_TOKENS,
            timeoutMs,
          });
          actual = 'usage' in result ? result.usage : null;
          delivered = result.kind === 'output' ? true : result.kind === 'timeout' ? 'unknown' : false;
          return result;
        } finally {
          if (ticket) await options.usage?.settle(ticket, actual, delivered);
        }
      }, { timeoutMs: options.timeoutMs ?? INTERPRET_TIMEOUT_MS });
      if (outcome.kind === 'timeout') throw unavailable('Interpreting the command took too long. Nothing was changed. Try again.');
      if (outcome.kind === 'error') throw unavailable('Commands are unavailable right now. Nothing was changed. Try again.');
      await requireAiConsent(consent, owner, REVOKED_DURING_REQUEST); // revoked during the call -> no draft is saved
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
