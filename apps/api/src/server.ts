import { createApp } from './app.js';
import { every, samplePool, sampleQueue } from './observability/gauges.js';
import { configureLogging, installCrashReporter, logEvent } from './observability/log.js';
import { observedFetch } from './observability/provider.js';
import { ConfigurationError, readApiConfig, readTrustedProxies } from './config.js';
import { PostgresDatabase } from './database.js';
import { readDatabasePoolConfig } from './data/pool-config.js';
import { identityConfig, SupabaseIdentity } from './modules/identity/auth.js';
import { readAllowedOrigins } from './modules/identity/origins.js';
import OpenAI from 'openai';
import { transcriptionConfig } from './modules/transcription/config.js';
import { accountErasureConfig, HttpDeletionMailer, SupabaseAccountAdmin } from './modules/account/provider.js';
import { createOpenAITranscriber } from './modules/transcription/provider.js';
import { classificationJobsConfig } from './modules/jobs/config.js';
import { commandsConfig } from './modules/commands/config.js';
import { createOpenAIInterpreter } from './modules/commands/provider.js';
import { readOwnerLimits } from './security/limits.js';
import { stdoutAccessLog } from './security/access-log.js';
import { readClientPolicy } from './modules/compat/policy.js';
import { readUsageLimits, UsageGovernor } from './modules/usage/governor.js';
import { PlanMeter, readPlanPolicy } from './modules/usage/plan.js';
import { readBudgetPolicy } from './modules/usage/budget-policy.js';
import { BudgetLedger } from './modules/usage/ledger.js';
import { assertTestAdapterAllowed, catalogGaps, entitlementsEnabled, readProductMap, readProductPeriods } from './modules/entitlements/config.js';
import { EntitlementService } from './modules/entitlements/service.js';
import { confirmRedemptionFromStoreEvent, ReferralRedemption } from './modules/referral/redemption.js';
import { ReferralLedger } from './modules/referral/ledger.js';
import { readShareUrlBase, ReferralStatusReader } from './modules/referral/status.js';
import { ContractService, readFinanceOperators } from './modules/organizations/contracts.js';
import { OrganizationBudgetService } from './modules/organizations/budget.js';
import { TestStoreAdapter } from './modules/entitlements/test-adapter.js';
import { TopUpService } from './modules/wallet/service.js';
import { readTopUpCatalog } from './modules/wallet/config.js';
import { TestTopUpAdapter } from './modules/wallet/test-adapter.js';
import type { TopUpAdapter } from './modules/wallet/adapter.js';
import { TemplatePackService } from './modules/template-packs/service.js';
import { assertPackProducts, readPackProducts } from './modules/template-packs/config.js';
import { TestPackAdapter } from './modules/template-packs/test-adapter.js';
import type { PackAdapter } from './modules/template-packs/adapter.js';
import { loadCatalog } from './modules/templates/catalog.js';
import type { StoreAdapter } from './modules/entitlements/adapter.js';

async function main() {
  configureLogging({ service: 'api' });
  installCrashReporter();
  const config = readApiConfig(process.env);
  const identity = identityConfig(process.env);
  const erasure = accountErasureConfig(process.env); // DC-040: owner-supplied; deletion answers 503 without it
  const voice = transcriptionConfig(process.env); // DC-020: undefined (off) unless TRANSCRIPTION_ENABLED=true
  const verifier = identity ? new SupabaseIdentity(identity) : undefined;
  const commands = commandsConfig(process.env); // DC-021: undefined (off) unless COMMANDS_ENABLED=true
  const classification = classificationJobsConfig(process.env); // DC-045: undefined (off) unless CLASSIFICATION_ENABLED=true
  const limits = readOwnerLimits(process.env); // DC-029: per-owner provider limits (defaults in security/limits.ts)
  const clientPolicy = readClientPolicy(process.env); // DC-051: minimum versions, blocked builds, feature switches
  const accessLog = (process.env.API_ACCESS_LOG ?? '').trim().toLowerCase();
  if (!['', 'on', 'off'].includes(accessLog)) throw new ConfigurationError(['API_ACCESS_LOG']);
  const database = new PostgresDatabase(config.databaseUrl, readDatabasePoolConfig(process.env));
  // DC-048: quotas shared through PostgreSQL by every replica. DC-058: plus the account's plan allowance or bought units.
  const planMeter = new PlanMeter(database, readPlanPolicy(process.env));
  const usage = new UsageGovernor(database, readUsageLimits(process.env), { plan: planMeter, ledger: new BudgetLedger(readBudgetPolicy(process.env)) }); // DC-065: one budget ledger
  // DC-056: verified subscriptions. Off unless ENTITLEMENTS_ENABLED=true. No real Apple or Google adapter ships yet
  // (needs owner store credentials), so only the signed TEST adapter can be switched on, and only in local or test environments.
  const adapters: StoreAdapter[] = [];
  const topUpAdapters: TopUpAdapter[] = [];
  const packAdapters: PackAdapter[] = [];
  const testSecret = process.env.STORE_TEST_ADAPTER_SECRET?.trim();
  if (testSecret) {
    if (!entitlementsEnabled(process.env)) throw new ConfigurationError(['STORE_TEST_ADAPTER_SECRET']);
    assertTestAdapterAllowed(process.env); // only PLANPAL_ENV=local or test; staging and production refuse
    adapters.push(new TestStoreAdapter('apple', testSecret), new TestStoreAdapter('google', testSecret));
    topUpAdapters.push(new TestTopUpAdapter('apple', testSecret), new TestTopUpAdapter('google', testSecret));
    packAdapters.push(new TestPackAdapter('apple', testSecret), new TestPackAdapter('google', testSecret));
  }
  // DC-067: bought units. Same rule: no real store adapter ships yet, products come only from STORE_TOPUPS (none built in).
  const wallet = new TopUpService(database, planMeter, { adapters: topUpAdapters, catalog: readTopUpCatalog(process.env) });
  // DC-073: paid template packs (non-consumable). Same rule: no real store adapter ships yet, products come only from STORE_TEMPLATE_PACKS (none built in),
  // and every listed pack must be a paid pack of the DC-072 catalog.
  const packProducts = readPackProducts(process.env);
  assertPackProducts(packProducts, loadCatalog());
  const templatePacks = new TemplatePackService(database, { adapters: packAdapters, products: packProducts });
  const products = readProductMap(process.env);
  const periods = readProductPeriods(process.env);
  const entitlements = new EntitlementService(database, { adapters, products, periods, onOfferRedeemed: confirmRedemptionFromStoreEvent });
  // DC-066: say plainly (names only) when a platform's catalog lacks one of the four approved products. Not fatal: DC-055 store setup may still be open.
  if (entitlementsEnabled(process.env)) {
    for (const platform of ['apple', 'google'] as const) {
      const gaps = catalogGaps(products, periods, platform);
      if (gaps.length > 0) logEvent('entitlement_catalog_gap', { platform, missing: gaps.join(',') });
    }
  }
  const paid = entitlementsEnabled(process.env) ? entitlements : undefined; // feature gates use it only when enabled
  // DC-061: referral routes only with REFERRALS_ENABLED=true. No store offer signer ships (owner key), so an Apple
  // promotional offer answers 503 until one is configured; Google offers need no server signature.
  const referralsFlag = (process.env.REFERRALS_ENABLED ?? '').trim().toLowerCase();
  if (!['', 'true', 'false'].includes(referralsFlag)) throw new ConfigurationError(['REFERRALS_ENABLED']);
  const referrals = referralsFlag === 'true' ? (() => {
    const ledger = new ReferralLedger(database);
    const redemption = new ReferralRedemption(database);
    return { ledger, redemption, status: new ReferralStatusReader(database, ledger, redemption, readShareUrlBase(process.env)) };
  })() : undefined;
  const app = createApp({ database, clientPolicy, entitlements, wallet, usage: planMeter, templatePacks, ...(referrals ? { referrals } : {}),
    orgBudgets: new OrganizationBudgetService(database, { operators: readFinanceOperators(process.env) }), // DC-071: the same finance operators set organization caps
    contracts: new ContractService(database, { operators: readFinanceOperators(process.env) }), // DC-070: finance operators come from the environment, never from source
    trustedProxies: readTrustedProxies(process.env),
    ...(accessLog === 'off' ? {} : { accessLog: stdoutAccessLog }), // DC-029: allow-listed fields only
    ...(verifier ? { identity: verifier } : {}),
    account: {
      ...(verifier ? { sessions: verifier } : {}),
      ...(erasure.admin ? { admin: new SupabaseAccountAdmin(erasure.admin) } : {}),
      ...(erasure.mail ? { mailer: new HttpDeletionMailer(erasure.mail) } : {}),
      ...(erasure.publicOrigin ? { publicOrigin: erasure.publicOrigin } : {}),
    },
    allowedOrigins: readAllowedOrigins(process.env.ALLOWED_ORIGINS),
    ...(voice ? { transcription: {
      provider: createOpenAITranscriber(new OpenAI({ apiKey: voice.apiKey, maxRetries: 0, fetch: observedFetch('transcription') })),
      model: voice.model, allowedOwners: voice.allowedOwners, limits: limits.transcription, usage, ...(paid ? { entitlements: paid } : {}),
    } } : {}),
    ...(classification ? { classification } : {}),
    ...(commands ? { commands: {
      provider: createOpenAIInterpreter(new OpenAI({ apiKey: commands.apiKey, maxRetries: 0, fetch: observedFetch('commands') })),
      model: commands.model, allowedOwners: commands.allowedOwners,
      perMinute: limits.commands.perMinute, perDay: limits.commands.perDay, usage, ...(paid ? { entitlements: paid } : {}),
    } } : {}),
  });
  const stop = () => { void app.close().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await app.listen({ host: config.host, port: config.port });
  process.stdout.write('Plan Pal API started.\n');
  // DC-047: sampled by the API so queue lag stays visible even when every worker is down.
  every(async () => { samplePool(database); await sampleQueue(database); });
}

void main().catch((error: unknown) => {
  process.stderr.write(error instanceof ConfigurationError ? `${error.message}\n` : 'API startup failed.\n');
  process.exitCode = 1;
});
