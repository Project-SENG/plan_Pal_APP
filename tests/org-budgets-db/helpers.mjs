import { randomUUID } from 'node:crypto';
import { createApp } from '../../apps/api/src/app.ts';
import { OrganizationBudgetService } from '../../apps/api/src/modules/organizations/budget.ts';
import { OrganizationService } from '../../apps/api/src/modules/organizations/service.ts';
import { ContractService } from '../../apps/api/src/modules/organizations/contracts.ts';
import { EntitlementService } from '../../apps/api/src/modules/entitlements/service.ts';
import { DEFAULT_PLAN_POLICY, PlanMeter } from '../../apps/api/src/modules/usage/plan.ts';
import { UsageGovernor } from '../../apps/api/src/modules/usage/governor.ts';
import { BudgetLedger } from '../../apps/api/src/modules/usage/ledger.ts';
import { consentGranted, createLedgerEnv, identity, limits, multipartAudio, REQUEST_MICROS, REQUEST_TOKENS, request, roomy, shared, subscribe, wav } from '../budget-db/helpers.mjs';

export { consentGranted, identity, limits, multipartAudio, REQUEST_MICROS, REQUEST_TOKENS, request, roomy, shared, subscribe, wav };

/** SIMULATED finance operator: a made-up account id the test deployment lists in FINANCE_OPERATOR_IDS. */
export const FINANCE = randomUUID();
/** A cap nobody reaches in a test. ASSUMED like every other number here; nothing is an approved price. */
export const BIG = 1_000_000_000;
export const caps = (patch = {}) => ({ day_micros: BIG, day_tokens: BIG, month_micros: BIG, month_tokens: BIG, ...patch });

/** The budget-db environment (two replicas, one scratch database) plus organization fixtures and org-funded governors. */
export async function createOrgEnv() {
  const env = await createLedgerEnv();
  return {
    ...env,
    async reset() {
      await env.reset();
      await env.admin.query('DELETE FROM org_budget_spend; DELETE FROM organizations;'); // members, contracts, caps, seats, counters follow by cascade
    },
    /** An organization with the given roles (the first person is the owner). Returns the organization id and the people. */
    async org(roles = ['owner', 'member', 'member']) {
      const people = roles.map(() => randomUUID());
      for (const person of people) await env.admin.query('INSERT INTO user_profiles(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [person]);
      const { rows } = await env.admin.query("INSERT INTO organizations(name, seat_limit) VALUES ('Fixture University', 100) RETURNING id");
      for (const [i, person] of people.entries()) await env.admin.query('INSERT INTO organization_members(org_id, user_id, role) VALUES ($1, $2, $3)', [rows[0].id, person, roles[i]]);
      return { id: rows[0].id, people };
    },
    /** Sets the caps of an organization (no row = no funded AI at all). */
    async fund(orgId, { org = caps(), seat = caps(), state = 'active', reason = null } = {}) {
      await env.admin.query(`
        INSERT INTO org_budgets(org_id, funding_state, suspended_reason, org_day_micros, org_day_tokens, org_month_micros, org_month_tokens, seat_day_micros, seat_day_tokens, seat_month_micros, seat_month_tokens)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (org_id) DO UPDATE SET funding_state = EXCLUDED.funding_state, suspended_reason = EXCLUDED.suspended_reason, org_day_micros = EXCLUDED.org_day_micros, org_day_tokens = EXCLUDED.org_day_tokens,
          org_month_micros = EXCLUDED.org_month_micros, org_month_tokens = EXCLUDED.org_month_tokens, seat_day_micros = EXCLUDED.seat_day_micros, seat_day_tokens = EXCLUDED.seat_day_tokens,
          seat_month_micros = EXCLUDED.seat_month_micros, seat_month_tokens = EXCLUDED.seat_month_tokens`,
      [orgId, state, state === 'suspended' ? (reason ?? 'fixture suspension') : null, org.day_micros, org.day_tokens, org.month_micros, org.month_tokens, seat.day_micros, seat.day_tokens, seat.month_micros, seat.month_tokens]);
    },
    /** One governor per replica with the personal plan meter AND the ledger: the realistic wiring, so a fallback would be possible if the code allowed it. */
    governors: (budget = roomy()) => env.ledgerGovernors(budget, {}, DEFAULT_PLAN_POLICY),
    /** An API replica (own pool) with every service the organization budget touches. */
    app(index, { commands, voice, budget = roomy() } = {}) {
      const database = env.replicas[index];
      const usage = new UsageGovernor(database, limits(), { plan: new PlanMeter(database, DEFAULT_PLAN_POLICY), ledger: new BudgetLedger(budget) });
      return createApp({
        database: shared(database), identity, consent: consentGranted,
        organizations: new OrganizationService(database), contracts: new ContractService(database, { operators: new Set([FINANCE]) }),
        orgBudgets: new OrganizationBudgetService(database, { operators: new Set([FINANCE]) }),
        ...(commands ? { commands: { provider: commands, model: 'test-model', allowedOwners: new Set(), entitlements: new EntitlementService(database), usage, perMinute: 1000, perDay: 10_000, timeoutMs: 2000 } } : {}),
        ...(voice ? { transcription: { provider: voice, model: 'whisper-test', allowedOwners: new Set(), entitlements: new EntitlementService(database), usage, limits: { perMinute: 100, perDay: 1000 } } } : {}),
      });
    },
  };
}

/** A funded request: the explicit funding context is the organization id. */
export const funded = (owner, orgId, patch = {}) => ({ ...request(owner), organizationId: orgId, ...patch });
export const as = (owner) => ({ authorization: `Bearer ${owner}` });
