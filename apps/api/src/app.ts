import { registerPlans } from './modules/domain/plans.js';
import { registerSchedule } from './modules/domain/schedule.js';
import { registerAvailability } from './modules/domain/availability.js';
import { registerTasks } from './modules/domain/tasks.js';
import { registerProfiles } from './modules/domain/profiles.js';
import { registerClassificationLifecycle } from './modules/domain/classification-lifecycle.js';
import { DomainError, invalid } from './modules/domain/http.js';
import { registerTranscription, type TranscriptionOptions } from './modules/transcription/route.js';
import { registerCommandExecution } from './modules/commands/apply.js';
import { registerCommands, type CommandOptions } from './modules/commands/route.js';
import { autoClassify, registerJobs, type ClassificationJobsOptions } from './modules/jobs/route.js';
import Fastify from 'fastify';
import { registerObservability } from './observability/http.js';
import { TRACE_HEADER, traceIdFrom } from './observability/trace.js';
import { registerIdentity } from './modules/identity/boundary.js';
import type { IdentityVerifier } from './modules/identity/auth.js';
import { type DatabaseDependency, unavailableDatabase } from './database.js';
import { AccountErasure, type AccountErasureDependencies } from './modules/account/erasure.js';
import { registerAccount, type AccountRouteLimits } from './modules/account/routes.js';
import { EntitlementService } from './modules/entitlements/service.js';
import { registerEntitlements } from './modules/entitlements/route.js';
import { TopUpService } from './modules/wallet/service.js';
import { registerWallet } from './modules/wallet/route.js';
import { TemplatePackService } from './modules/template-packs/service.js';
import { registerTemplatePacks } from './modules/template-packs/route.js';
import { PlanMeter } from './modules/usage/plan.js';
import { registerUsage } from './modules/usage/route.js';
import { OrganizationService } from './modules/organizations/service.js';
import { registerOrganizations } from './modules/organizations/route.js';
import { registerReferrals, type ReferralOptions } from './modules/referral/route.js';
import { ContractService } from './modules/organizations/contracts.js';
import { registerContracts } from './modules/organizations/contract-route.js';
import { OrganizationBudgetService } from './modules/organizations/budget.js';
import { registerOrganizationBudgets } from './modules/organizations/budget-route.js';
import { loadCatalog, type Catalog } from './modules/templates/catalog.js';
import { registerTemplates, type TemplateOptions } from './modules/templates/route.js';

declare module 'fastify' { interface FastifyInstance { accountIdle(): Promise<void> } }

export type AccountDependencies = Omit<AccountErasureDependencies, 'database'> & { limits?: AccountRouteLimits };

import { LIMITS } from './security/limits.js';
import { noteError, registerAccessLog, type AccessLogSink } from './security/access-log.js';
import { databaseConsentGate, registerConsents, type ConsentGate } from './modules/consent/consent.js';
import { DEFAULT_POLICY, type ClientPolicy } from './modules/compat/policy.js';
import { registerClientCompatibility } from './modules/compat/route.js';

/** A request-time content-type parser error with a 4xx status (Fastify `FST_ERR_CTP_*`). */
function isClientBodyError(error: unknown, code: unknown) {
  const status = typeof error === 'object' && error !== null && 'statusCode' in error ? Number(error.statusCode) : 0;
  return String(code).startsWith('FST_ERR_CTP_') && status >= 400 && status < 500;
}

/** The shipped catalog, read and checked once per process. A broken catalog stops startup (file names only). */
let shippedCatalog: Catalog | undefined;
export const defaultCatalog = () => (shippedCatalog ??= loadCatalog());

export function createApp(dependencies: { wallet?: TopUpService; usage?: PlanMeter; database?: DatabaseDependency; identity?: IdentityVerifier; allowedOrigins?: readonly string[]; transcription?: TranscriptionOptions; commands?: CommandOptions; classification?: ClassificationJobsOptions; accessLog?: AccessLogSink; consent?: ConsentGate; account?: AccountDependencies; trustedProxies?: string[]; clientPolicy?: ClientPolicy; entitlements?: EntitlementService; organizations?: OrganizationService; referrals?: ReferralOptions; contracts?: ContractService; templates?: TemplateOptions; orgBudgets?: OrganizationBudgetService; templatePacks?: TemplatePackService } = {}) {
  const database = dependencies.database ?? unavailableDatabase;
  // DC-041: AI-sharing consent read from the database before every provider transmission.
  const consent = dependencies.consent ?? databaseConsentGate(database);
  // DC-029: no framework logger (it would record URLs with search text); the
  // access log below writes allow-listed fields only.
  // DC-047: a trace id per request (from the trace header when it is well formed).
  const app = Fastify({ logger: false, genReqId: (request) => traceIdFrom(request.headers[TRACE_HEADER]), trustProxy: dependencies.trustedProxies?.length ? dependencies.trustedProxies : false });
  registerObservability(app); // first, so refused requests are traced too
  // DC-029: JSON and text bodies are capped well above the largest contract-valid
  // body (instead of Fastify's 1 MiB default); the audio route keeps its own parser and limit.
  const json = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser(['application/json', 'text/plain']);
  app.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: LIMITS.jsonBodyBytes }, json);
  app.addContentTypeParser('text/plain', { parseAs: 'string', bodyLimit: LIMITS.jsonBodyBytes }, (_request, body, done) => { done(null, body); });
  registerAccessLog(app, dependencies.accessLog);
  // DC-051: minimum-version check and server-side feature switches run before sign-in is checked.
  registerClientCompatibility(app, dependencies.clientPolicy ?? DEFAULT_POLICY);
  registerIdentity(app, dependencies.identity, dependencies.allowedOrigins ?? [], database);
  registerProfiles(app, database);
  registerAvailability(app, database);
  registerSchedule(app, database);
  registerPlans(app, database);
  const classify = autoClassify(dependencies.classification);
  registerTasks(app, database, classify);
  registerJobs(app, database, dependencies.classification);
  registerClassificationLifecycle(app, database);
  registerConsents(app, database);
  // DC-056: verified subscription entitlements. Without store adapters the account reads as Free and a proof is refused with 503.
  const meter = dependencies.usage ?? new PlanMeter(database);
  const topups = dependencies.wallet ?? new TopUpService(database, meter); // DC-067: no store adapter or product configured: a purchase answers 503, the balance reads as empty
  const packs = dependencies.templatePacks ?? new TemplatePackService(database); // DC-073: no store adapter or product configured: a purchase answers 503, the list reads from the account's rows
  registerEntitlements(app, dependencies.entitlements ?? new EntitlementService(database), Date.now, dependencies.wallet, dependencies.templatePacks);
  registerWallet(app, topups);
  registerTemplatePacks(app, packs);
  registerUsage(app, meter); // DC-068: the usage screen reads the plan allowance and bought units
  // DC-069: organizations, members, invitations and seats. Administration only; no route reads task data.
  registerOrganizations(app, dependencies.organizations ?? new OrganizationService(database));
  // DC-061: referral screen API. Absent (REFERRALS_ENABLED not true): the routes do not exist (404).
  if (dependencies.referrals) registerReferrals(app, dependencies.referrals);
  // DC-070: contract lifecycle. Without an operator list nobody can use the finance routes.
  registerContracts(app, dependencies.contracts ?? new ContractService(database));
  // DC-071: organization AI budgets. Aggregate numbers only; the caps are set by finance operators.
  registerOrganizationBudgets(app, dependencies.orgBudgets ?? new OrganizationBudgetService(database));
  // DC-072: the reviewed template catalog (config/templates). Free to browse; importing creates ordinary tasks.
  registerTemplates(app, database, dependencies.templates ?? { catalog: defaultCatalog() });
  registerTranscription(app, dependencies.transcription, consent);
  registerCommandExecution(app, database, classify);
  registerCommands(app, database, dependencies.commands, consent);
  const { limits, ...account } = dependencies.account ?? {};
  const erasure = new AccountErasure({ database, ...account }); // DC-040
  registerAccount(app, erasure, limits);
  app.decorate('accountIdle', () => erasure.idle());
  app.addHook('onClose', async () => { await erasure.idle(); await database.close(); });
  app.setNotFoundHandler(async (request, reply) => {
    noteError(request, 'NOT_FOUND');
    return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Resource not found.', requestId: request.id } });
  });
  app.setErrorHandler(async (error, request, reply) => {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    const domain = error instanceof DomainError ? error
      : code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? new DomainError(422, 'VALIDATION_ERROR', 'The upload is too large.') // DC-020: bounded uploads
      // DC-031: malformed JSON, an empty JSON body or an unsupported content type is the
      // client's error (Fastify gives it a 4xx); it was reported as 500 INTERNAL_ERROR.
      : isClientBodyError(error, code) ? invalid()
      : ['23514','22003','22007','22008'].includes(String(code)) ? invalid()
      // DC-040: a request for an erased account (tombstone trigger) ends that session.
      : code === 'PE410' ? new DomainError(401, 'UNAUTHENTICATED', 'Your session is invalid or expired.') : undefined;
    if (domain) {
      noteError(request, domain.code, error);
      return reply.code(domain.status).send({ error: {
        code: domain.code, message: domain.message, requestId: request.id,
        ...(domain.resetAt ? { reset_at: domain.resetAt.toISOString() } : {}),
      } });
    }
    const validation = typeof error === 'object' && error !== null && 'validation' in error && Array.isArray(error.validation);
    noteError(request, validation ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR', error);
    return reply.code(validation ? 422 : 500).send({
      error: { code: validation ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR', message: validation ? 'Invalid request.' : 'Internal server error.', requestId: request.id },
    });
  });
  app.get('/health/live', {
    schema: { response: { 200: { type: 'object', required: ['status'], additionalProperties: false, properties: { status: { const: 'ok', type: 'string' } } } } },
  }, async () => ({ status: 'ok' }));

  app.get('/health/ready', {
    schema: { response: {
      200: { type: 'object', required: ['status'], additionalProperties: false, properties: { status: { const: 'ready', type: 'string' } } },
      503: { type: 'object', required: ['status', 'pending'], additionalProperties: false, properties: { status: { const: 'not_ready', type: 'string' }, pending: { type: 'array', items: { type: 'string' } } } },
    } },
  }, async (_request, reply) => {
    try {
      await database.ping();
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'not_ready', pending: ['database'] });
    }
  });
  return app;
}
