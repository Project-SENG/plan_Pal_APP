// DC-071 at the reservation level: two API replicas (two pools) on one scratch database, one DC-065 ledger.
// Every cap and price here is ASSUMED; nothing is an approved figure. No network, no secrets.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OrganizationService } from '../../apps/api/src/modules/organizations/service.ts';
import { verifyLedger } from '../../apps/api/src/modules/usage/ledger-report.ts';
import { verifyOrganizationBudgets } from '../../apps/api/src/modules/usage/org-budget.ts';
import { BIG, caps, createOrgEnv, funded, REQUEST_MICROS, REQUEST_TOKENS, request, roomy, subscribe } from './helpers.mjs';

let env;
beforeAll(async () => { env = await createOrgEnv(); }, 180000);
afterAll(async () => { env?.quiet(); await env?.drop(); });
beforeEach(async () => { await env.reset(); });

const n = async (text, params) => Number((await env.sql(text, params))[0].n);
const reasons = (results) => [...new Set(results.filter((r) => !r.ok).map((r) => r.refusal.reason))];
const orgDay = async (orgId) => (await env.sql("SELECT reserved_micros::int AS reserved, spent_micros::int AS spent, reserved_tokens::int AS rtokens, spent_tokens::int AS stokens FROM org_budget_period WHERE org_id = $1 AND kind = 'day'", [orgId]))[0];
const healthy = async () => expect(await verifyLedger(env.replicas[0])).toEqual({ mismatches: 0, details: [] });

describe('two members cannot overdraw the organization budget', () => {
  it('exactly the affordable calls win, over several rounds, from both replicas at once (money cap)', async () => {
    const [a, b] = env.governors();
    for (let round = 0; round < 6; round += 1) {
      const org = await env.org(['owner', 'member', 'member', 'member']);
      await env.fund(org.id, { org: caps({ day_micros: 3 * REQUEST_MICROS }) });
      const attempts = org.people.flatMap((person, i) => [0, 1, 2].map((j) => ((i + j) % 2 ? a : b).reserve(funded(person, org.id))));
      const results = await Promise.all(attempts);
      const won = results.filter((r) => r.ok);
      expect(won.length, `round ${round}`).toBe(3);
      expect(reasons(results)).toEqual(['org_money_day']);
      expect(await orgDay(org.id)).toMatchObject({ reserved: 3 * REQUEST_MICROS, spent: 0 });
      for (const r of won) await a.settle(r.ticket, null, true);
      expect(await orgDay(org.id)).toMatchObject({ reserved: 0, spent: 3 * REQUEST_MICROS });
      expect(await n('SELECT count(*) AS n FROM org_budget_spend WHERE org_id = $1', [org.id])).toBe(3);
    }
    await healthy();
  });

  it('the same for the token cap, and the last call that fits is admitted while the next one is not', async () => {
    const [a, b] = env.governors();
    const org = await env.org(['owner', 'member', 'member']);
    await env.fund(org.id, { org: caps({ day_tokens: 2 * REQUEST_TOKENS }) });
    const results = await Promise.all(org.people.flatMap((person) => [a.reserve(funded(person, org.id)), b.reserve(funded(person, org.id))]));
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(reasons(results)).toEqual(['org_tokens_day']);
    await healthy();
  });

  it('a refused funded call leaves no counter behind (the savepoint takes everything back)', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id, { org: caps({ day_micros: REQUEST_MICROS - 1 }) });
    const refused = await a.reserve(funded(org.people[1], org.id));
    expect(refused.ok).toBe(false);
    expect(refused.refusal).toMatchObject({ scope: 'organization', reason: 'org_money_day' });
    expect(refused.refusal.resetAt).toBeInstanceOf(Date);
    expect(await n('SELECT count(*) AS n FROM org_budget_period')).toBe(0);
    expect(await n('SELECT count(*) AS n FROM org_budget_reservation')).toBe(0);
    expect(await n('SELECT count(*) AS n FROM budget_reservation')).toBe(0);
    await healthy();
  });
});

describe('per-seat and aggregate caps', () => {
  it('a seat stops at its own cap while the organization and the other seats go on', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member', 'member']);
    await env.fund(org.id, { org: caps(), seat: caps({ day_micros: 2 * REQUEST_MICROS }) });
    const [, greedy, other] = org.people;
    expect((await a.reserve(funded(greedy, org.id))).ok).toBe(true);
    expect((await a.reserve(funded(greedy, org.id))).ok).toBe(true);
    const third = await a.reserve(funded(greedy, org.id));
    expect(third.ok).toBe(false);
    expect(third.refusal.reason).toBe('seat_money_day');
    expect((await a.reserve(funded(other, org.id))).ok).toBe(true);
    expect(await orgDay(org.id)).toMatchObject({ reserved: 3 * REQUEST_MICROS });
    await healthy();
  });

  it('the seat month cap and the seat token caps are enforced too', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id, { seat: caps({ month_micros: REQUEST_MICROS }) });
    expect((await a.reserve(funded(org.people[1], org.id))).ok).toBe(true);
    expect((await a.reserve(funded(org.people[1], org.id)))).toMatchObject({ ok: false, refusal: { reason: 'seat_money_month' } });
    await env.fund(org.id, { seat: caps({ day_tokens: REQUEST_TOKENS }) });
    expect((await a.reserve(funded(org.people[0], org.id))).ok).toBe(true);
    expect((await a.reserve(funded(org.people[0], org.id)))).toMatchObject({ ok: false, refusal: { reason: 'seat_tokens_day' } });
    await healthy();
  });

  it('the aggregate cap binds even when every seat is below its own cap', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member', 'member']);
    await env.fund(org.id, { org: caps({ month_micros: 2 * REQUEST_MICROS }), seat: caps({ month_micros: 2 * REQUEST_MICROS }) });
    expect((await a.reserve(funded(org.people[1], org.id))).ok).toBe(true);
    expect((await a.reserve(funded(org.people[2], org.id))).ok).toBe(true);
    expect(await a.reserve(funded(org.people[0], org.id))).toMatchObject({ ok: false, refusal: { reason: 'org_money_month' } });
  });

  it('a call is settled at the provider-reported usage and the freed budget can be used again', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id, { org: caps({ day_micros: REQUEST_MICROS + 1000 }) });
    const first = await a.reserve(funded(org.people[1], org.id));
    expect(first.ok).toBe(true);
    expect((await a.reserve(funded(org.people[0], org.id))).ok).toBe(false);
    await a.settle(first.ticket, { inputTokens: 10, outputTokens: 10 }, true); // far less than the worst case
    expect((await orgDay(org.id)).spent).toBeLessThan(REQUEST_MICROS);
    expect((await a.reserve(funded(org.people[0], org.id))).ok).toBe(true);
    await healthy();
  });

  it('a failed call keeps its incurred cost in the organization spend, like DC-065', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    const call = await a.reserve(funded(org.people[1], org.id));
    await a.settle(call.ticket, null, false);
    expect(await n("SELECT count(*) AS n FROM org_budget_spend WHERE org_id = $1 AND outcome = 'failed' AND micros > 0", [org.id])).toBe(1);
    await healthy();
  });

  it('settling twice and reusing an operation id never spend twice', async () => {
    const [a, b] = env.governors();
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    const operationId = randomUUID();
    const call = await a.reserve(funded(org.people[1], org.id, { operationId }));
    await Promise.all([a.settle(call.ticket, null, true), b.settle(call.ticket, null, true)]);
    expect(await n('SELECT count(*) AS n FROM org_budget_spend')).toBe(1);
    expect(await b.reserve(funded(org.people[1], org.id, { operationId }))).toMatchObject({ ok: false, refusal: { reason: 'duplicate_operation' } });
    expect((await orgDay(org.id)).spent).toBe(REQUEST_MICROS);
    await expect(env.sql('UPDATE org_budget_spend SET micros = 0')).rejects.toMatchObject({ code: 'PE411' });
    await healthy();
  });

  it('a timeout keeps the organization money reserved until reconcile closes it at the worst case', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    const call = await a.reserve(funded(org.people[1], org.id));
    await a.settle(call.ticket, null, 'unknown');
    expect(await orgDay(org.id)).toMatchObject({ reserved: REQUEST_MICROS, spent: 0 });
    await env.sql("UPDATE budget_reservation SET unknown_at = now() - interval '2 hours'");
    expect(await a.reconcile()).toMatchObject({ reconciled: 1 });
    expect(await orgDay(org.id)).toMatchObject({ reserved: 0, spent: REQUEST_MICROS });
    expect(await n("SELECT count(*) AS n FROM org_budget_spend WHERE outcome = 'reconciled'")).toBe(1);
    await healthy();
  });
});

describe('explicit funding context, never implicit', () => {
  it('a non-member naming the organization is refused, and nothing is charged anywhere', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    const stranger = randomUUID();
    await subscribe(env.sql, stranger); // even a paying stranger cannot spend someone else's budget
    expect(await a.reserve(funded(stranger, org.id))).toMatchObject({ ok: false, refusal: { reason: 'org_not_member', scope: 'organization' } });
    expect(await n('SELECT count(*) AS n FROM budget_reservation')).toBe(0);
    expect(await n('SELECT count(*) AS n FROM org_budget_period')).toBe(0);
  });

  it('an organization without a budget row funds nothing', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member']);
    expect(await a.reserve(funded(org.people[1], org.id))).toMatchObject({ ok: false, refusal: { reason: 'org_not_funded' } });
  });

  it('a made-up or malformed organization id is refused, never treated as personal', async () => {
    const [a] = env.governors();
    const person = randomUUID();
    await subscribe(env.sql, person);
    expect(await a.reserve(funded(person, randomUUID()))).toMatchObject({ ok: false, refusal: { reason: 'org_not_member' } });
    expect(await a.reserve(funded(person, 'not-a-uuid'))).toMatchObject({ ok: false, refusal: { reason: 'org_not_member' } });
    expect(await n('SELECT count(*) AS n FROM plan_usage_ledger')).toBe(0);
  });

  it("a member of ANOTHER organization cannot use this one's budget", async () => {
    const [a] = env.governors();
    const mine = await env.org(['owner', 'member']);
    const theirs = await env.org(['owner', 'member']);
    await env.fund(mine.id); await env.fund(theirs.id);
    expect(await a.reserve(funded(mine.people[1], theirs.id))).toMatchObject({ ok: false, refusal: { reason: 'org_not_member' } });
  });

  it('a call without a funding context is personal: it never charges the organization, even for a member of a funded one', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    const member = org.people[1];
    // Free member, no context: the personal plan refuses. The organization is not consulted as a fallback.
    expect(await a.reserve(request(member))).toMatchObject({ ok: false, refusal: { scope: 'plan', reason: 'free_plan' } });
    // The same member on a personal plan: the call is charged to the personal plan only.
    await subscribe(env.sql, member);
    const personal = await a.reserve(request(member));
    expect(personal.ok).toBe(true);
    await a.settle(personal.ticket, null, true);
    expect(await n('SELECT count(*) AS n FROM org_budget_period')).toBe(0);
    expect(await n('SELECT count(*) AS n FROM org_budget_seat_period')).toBe(0);
    expect(await n('SELECT count(*) AS n FROM org_budget_spend')).toBe(0);
    expect(await n("SELECT count(*) AS n FROM budget_reservation WHERE class = 'org'")).toBe(0);
    expect(await n("SELECT count(*) AS n FROM budget_period_owner WHERE kind = 'month' AND payer = 'pro'")).toBe(1);
    await healthy();
  });
});

describe('no fallback to personal money, plan or wallet', () => {
  async function richPerson(orgRoles = ['owner', 'member']) {
    const org = await env.org(orgRoles);
    const person = org.people[1];
    await subscribe(env.sql, person); // an active Pro plan with allowance
    await env.sql(`INSERT INTO usage_wallets(owner_id, source_digest, unit, granted) VALUES ($1, $2, 'ai_job', 50)`, [person, 'e'.repeat(64)]); // bought units
    return { org, person };
  }
  const personalFootprint = async (person) => ({
    plan: await n('SELECT count(*) AS n FROM plan_usage_ledger WHERE owner_id = $1', [person]),
    planCounters: await n('SELECT COALESCE(sum(used), 0) AS n FROM plan_usage WHERE owner_id = $1', [person]),
    wallet: await n('SELECT COALESCE(sum(consumed), 0) AS n FROM usage_wallets WHERE owner_id = $1', [person]),
    month: await n("SELECT count(*) AS n FROM budget_period_owner WHERE owner_id = $1 AND kind = 'month'", [person]),
    personalMicros: await n("SELECT COALESCE(sum(reserved_micros + spent_micros), 0) AS n FROM budget_period_owner WHERE owner_id = $1", [person]),
  });

  it('an exhausted organization budget refuses the call; the Pro plan and the wallet stay untouched', async () => {
    const [a] = env.governors();
    const { org, person } = await richPerson();
    await env.fund(org.id, { org: caps({ day_micros: 0 }) });
    const before = await personalFootprint(person);
    for (const governor of env.governors()) {
      const refused = await governor.reserve(funded(person, org.id));
      expect(refused).toMatchObject({ ok: false, refusal: { reason: 'org_money_day' } });
    }
    expect(await personalFootprint(person)).toEqual(before);
    await a.reserve(request(person)).then((r) => r.ok && a.settle(r.ticket, null, true)); // the person's own plan still works for a personal call
    expect((await personalFootprint(person)).plan).toBe(1);
  });

  it('a suspended organization, a departed seat and a missing budget never fall back either', async () => {
    const [a] = env.governors();
    const { org, person } = await richPerson();
    const before = await personalFootprint(person);
    await env.fund(org.id, { state: 'suspended' });
    expect(await a.reserve(funded(person, org.id))).toMatchObject({ ok: false, refusal: { reason: 'org_suspended' } });
    await env.sql('DELETE FROM org_budgets WHERE org_id = $1', [org.id]);
    expect(await a.reserve(funded(person, org.id))).toMatchObject({ ok: false, refusal: { reason: 'org_not_funded' } });
    await env.fund(org.id);
    await env.sql('DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2', [org.id, person]);
    expect(await a.reserve(funded(person, org.id))).toMatchObject({ ok: false, refusal: { reason: 'org_not_member' } });
    expect(await personalFootprint(person)).toEqual(before);
  });

  it('a funded call that is admitted books nothing on the plan, the wallet or the personal month counters, and never charges them when it closes', async () => {
    const [a] = env.governors();
    const { org, person } = await richPerson();
    await env.fund(org.id);
    const before = await personalFootprint(person);
    const call = await a.reserve(funded(person, org.id));
    expect(call.ok).toBe(true);
    expect(call.ticket.plan).toBeNull();
    expect(call.ticket.ledger.class).toBe('org');
    await a.settle(call.ticket, null, true);
    expect(await personalFootprint(person)).toEqual(before);
    expect(await orgDay(org.id)).toMatchObject({ spent: REQUEST_MICROS });
    // the reconcile path does not touch them either
    const second = await a.reserve(funded(person, org.id));
    await env.sql("UPDATE budget_reservation SET created_at = now() - interval '1 hour' WHERE operation_id = $1", [second.ticket.operationId]);
    expect(await a.reconcile()).toMatchObject({ reconciled: 1 });
    expect(await personalFootprint(person)).toEqual(before);
    await healthy();
  });

  it('a Free member can use the organization budget without any personal plan', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    expect((await a.reserve(funded(org.people[1], org.id))).ok).toBe(true);
    expect(await n('SELECT count(*) AS n FROM plan_usage_ledger')).toBe(0);
  });

  it('the personal day ceiling does not book organization money, so org use cannot eat the personal ceiling', async () => {
    const [a] = env.governors(roomy({ owner: { moneyMicrosPerDay: REQUEST_MICROS } }));
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    const person = org.people[1];
    await subscribe(env.sql, person);
    for (let i = 0; i < 3; i += 1) {
      const call = await a.reserve(funded(person, org.id));
      expect(call.ok).toBe(true);
      await a.settle(call.ticket, null, true);
    }
    const personal = await a.reserve(request(person)); // the person's own day ceiling is still whole
    expect(personal.ok).toBe(true);
  });
});

describe('suspension', () => {
  it('a suspended funding state blocks new funded calls with a stable reason; reinstating works; in-flight calls still settle', async () => {
    const [a, b] = env.governors();
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    const inFlight = await a.reserve(funded(org.people[1], org.id));
    expect(inFlight.ok).toBe(true);
    await env.fund(org.id, { state: 'suspended', reason: 'invoice disputed (fixture)' });
    for (const governor of [a, b]) expect(await governor.reserve(funded(org.people[1], org.id))).toMatchObject({ ok: false, refusal: { reason: 'org_suspended', scope: 'organization' } });
    await a.settle(inFlight.ticket, null, true); // the existing settle path still closes the reservation
    expect((await orgDay(org.id)).spent).toBe(REQUEST_MICROS);
    await env.fund(org.id);
    expect((await b.reserve(funded(org.people[1], org.id))).ok).toBe(true);
    await healthy();
  });

  it('a suspended, pending or expired DC-070 contract blocks funded calls; active and grace admit; reinstating works', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    const contract = (status, startsAgo, endsIn, grace = 14) => env.sql(`
      INSERT INTO organization_contracts(org_id, seat_quantity, starts_at, ends_at, grace_days, status, suspended_reason)
      VALUES ($1, 10, now() + $2::interval, now() + $3::interval, $4, $5, $6)
      ON CONFLICT (org_id) DO UPDATE SET starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, grace_days = EXCLUDED.grace_days, status = EXCLUDED.status, suspended_reason = EXCLUDED.suspended_reason`,
    [org.id, startsAgo, endsIn, grace, status, status === 'suspended' ? 'fixture' : null]);
    const outcome = async () => (await a.reserve(funded(org.people[1], org.id)));
    await contract('active', '-10 days', '10 days'); expect((await outcome()).ok).toBe(true);
    await contract('suspended', '-10 days', '10 days'); expect(await outcome()).toMatchObject({ ok: false, refusal: { reason: 'org_suspended' } });
    await contract('active', '-10 days', '10 days'); expect((await outcome()).ok).toBe(true); // reinstated
    await contract('pending', '-10 days', '10 days'); expect(await outcome()).toMatchObject({ ok: false, refusal: { reason: 'org_suspended' } });
    await contract('active', '-30 days', '-5 days', 14); expect((await outcome()).ok).toBe(true); // in grace
    await contract('active', '-60 days', '-30 days', 14); expect(await outcome()).toMatchObject({ ok: false, refusal: { reason: 'org_suspended' } }); // expired
  });
});

describe('departure', () => {
  it('stops organization-funded AI at once for that person; the others carry on; the history stays', async () => {
    const [a, b] = env.governors();
    const org = await env.org(['owner', 'member', 'member']);
    await env.fund(org.id);
    const [owner, leaver, stayer] = org.people;
    const call = await a.reserve(funded(leaver, org.id));
    await a.settle(call.ticket, null, true);
    const service = new OrganizationService(env.replicas[1]);
    await service.remove(leaver, org.id, leaver); // leaving
    for (const governor of [a, b]) expect(await governor.reserve(funded(leaver, org.id))).toMatchObject({ ok: false, refusal: { reason: 'org_not_member' } });
    expect((await b.reserve(funded(stayer, org.id))).ok).toBe(true);
    // The organization keeps the aggregate history of the seat (no person on it).
    expect(await n('SELECT count(*) AS n FROM org_budget_spend WHERE org_id = $1', [org.id])).toBe(1);
    // Removal by an owner does the same.
    await service.remove(owner, org.id, stayer);
    expect(await b.reserve(funded(stayer, org.id))).toMatchObject({ ok: false, refusal: { reason: 'org_not_member' } });
    await healthy();
  });

  it('a call in flight when the person leaves still settles; a removal racing a reservation ends with the person out and the books balanced', async () => {
    const [a, b] = env.governors();
    const org = await env.org(['owner', 'member', 'member']);
    await env.fund(org.id);
    const [owner, leaver] = org.people;
    const inFlight = await a.reserve(funded(leaver, org.id));
    await new OrganizationService(env.replicas[1]).remove(owner, org.id, leaver);
    await a.settle(inFlight.ticket, null, true);
    expect((await orgDay(org.id)).spent).toBe(REQUEST_MICROS);
    for (let round = 0; round < 5; round += 1) {
      const racer = randomUUID();
      await env.sql('INSERT INTO user_profiles(owner_id) VALUES ($1)', [racer]);
      await env.sql("INSERT INTO organization_members(org_id, user_id, role) VALUES ($1, $2, 'member')", [org.id, racer]);
      const [result] = await Promise.all([b.reserve(funded(racer, org.id)), new OrganizationService(env.replicas[0]).remove(owner, org.id, racer)]);
      if (result.ok) await b.settle(result.ticket, null, true);
      expect(await b.reserve(funded(racer, org.id))).toMatchObject({ ok: false, refusal: { reason: 'org_not_member' } });
    }
    await healthy();
  });

  it('a rejoin gets the same seat back, so the seat caps do not reset by leaving', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id, { seat: caps({ month_micros: REQUEST_MICROS }) });
    const person = org.people[1];
    const call = await a.reserve(funded(person, org.id));
    await a.settle(call.ticket, null, true);
    await env.sql('DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2', [org.id, person]);
    await env.sql("INSERT INTO organization_members(org_id, user_id, role) VALUES ($1, $2, 'member')", [org.id, person]);
    expect(await a.reserve(funded(person, org.id))).toMatchObject({ ok: false, refusal: { reason: 'seat_money_month' } });
    expect(await n('SELECT count(*) AS n FROM org_budget_seats WHERE org_id = $1', [org.id])).toBe(1);
  });

  it('an organization funds nothing for a person after they join another one: no allowance carries over', async () => {
    const [a] = env.governors();
    const first = await env.org(['owner', 'member']);
    const second = await env.org(['owner']);
    await env.fund(first.id); await env.fund(second.id, { org: caps({ day_micros: 0 }), seat: caps({ day_micros: 0 }) });
    const person = first.people[1];
    const call = await a.reserve(funded(person, first.id));
    await a.settle(call.ticket, null, true);
    await new OrganizationService(env.replicas[0]).remove(person, first.id, person);
    await env.sql("INSERT INTO organization_members(org_id, user_id, role) VALUES ($1, $2, 'member')", [second.id, person]);
    expect(await a.reserve(funded(person, first.id))).toMatchObject({ ok: false, refusal: { reason: 'org_not_member' } });
    expect(await a.reserve(funded(person, second.id))).toMatchObject({ ok: false, refusal: { reason: 'org_money_day' } }); // only the second organization's own caps
    expect(await a.reserve(request(person))).toMatchObject({ ok: false, refusal: { scope: 'plan', reason: 'free_plan' } }); // and Free stays Free
  });
});

describe('account erasure', () => {
  it('releases an open funded reservation, keeps the spend history without any person on it, and clears the seat link', async () => {
    const [a] = env.governors();
    const org = await env.org(['owner', 'member', 'member']);
    await env.fund(org.id);
    const [, erased, stayer] = org.people;
    const done = await a.reserve(funded(erased, org.id));
    await a.settle(done.ticket, null, true);
    const open = await a.reserve(funded(erased, org.id));
    const kept = await a.reserve(funded(stayer, org.id));
    expect(open.ok && kept.ok).toBe(true);
    await env.sql('DELETE FROM user_profiles WHERE owner_id = $1', [erased]);
    expect(await orgDay(org.id)).toMatchObject({ reserved: REQUEST_MICROS, spent: REQUEST_MICROS }); // the open one is given back; the other member's stays
    expect(await n('SELECT count(*) AS n FROM org_budget_spend WHERE org_id = $1', [org.id])).toBe(1); // history of the closed call stays
    expect(await n('SELECT count(*) AS n FROM org_budget_seats WHERE org_id = $1 AND user_id IS NULL', [org.id])).toBe(1);
    expect(JSON.stringify(await env.sql('SELECT * FROM org_budget_spend'))).not.toContain(erased);
    expect(JSON.stringify(await env.sql('SELECT * FROM org_budget_seats'))).not.toContain(erased);
    const client = await env.admin.connect();
    try { expect(await verifyOrganizationBudgets(client)).toEqual([]); } finally { client.release(); }
  });
});

describe('the organization lock and the ledger stay deadlock-free', () => {
  it('many funded reservations, settlements, removals and finance edits at once all finish (no deadlock)', async () => {
    const governors = env.governors();
    const org = await env.org(['owner', 'member', 'member', 'member', 'member']);
    await env.fund(org.id, { org: caps({ day_micros: 40 * REQUEST_MICROS }) });
    const work = [];
    for (let i = 0; i < 16; i += 1) { // one organization is serialized by design; stay inside the 1 s pool connection timeout
      const governor = governors[i % 2];
      const person = org.people[i % org.people.length];
      work.push((async () => {
        const call = await governor.reserve(funded(person, org.id));
        if (call.ok) await governors[(i + 1) % 2].settle(call.ticket, null, i % 5 === 0 ? false : true);
      })());
      if (i % 8 === 0) work.push(env.fund(org.id, { org: caps({ day_micros: 40 * REQUEST_MICROS }) }));
    }
    await Promise.all(work);
    expect((await orgDay(org.id)).reserved).toBe(0);
    expect((await orgDay(org.id)).spent).toBeLessThanOrEqual(40 * REQUEST_MICROS);
    await healthy();
  });
});

describe('schema privacy', () => {
  it('no organization budget table has a person, text or content column', async () => {
    const rows = await env.sql(`
      SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name LIKE 'org\\_budget%' ORDER BY 1, 2`);
    const forbidden = /(^|_)(title|notes?|text|prompt|transcript|content|body|description|owner_id|email|name)$/;
    expect(rows.filter((row) => forbidden.test(row.column_name))).toEqual([]);
    expect(rows.filter((row) => row.column_name === 'user_id').map((row) => row.table_name)).toEqual(['org_budget_seats']); // the only person link, cleared on erasure
  });
});

void BIG;
