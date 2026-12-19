// DC-070 through the real HTTP routes on PostgreSQL, two API replicas:
//  - unpaid client claims cannot activate a contract
//  - the billing role cannot read private tasks
//  - seat changes respect the contracted quantity
//  - expiry and grace are reported accurately and enforced
//  - every finance decision is audited, and the audit cannot be edited
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, createEnv, FINANCE, person } from './helpers.mjs';

let env, app, app2;
beforeAll(async () => { env = await createEnv(); [app, app2] = env.apps; }, 180000);
afterAll(async () => { await env?.drop(); });

const DAY = 86_400_000;
const terms = (over = {}) => ({ seat_quantity: 4, starts_at: new Date(Date.now() - DAY).toISOString(), ends_at: new Date(Date.now() + 30 * DAY).toISOString(), grace_days: 14, ...over });

async function makeOrg(owner = person()) {
  const r = await call(app, owner, 'POST', '/organizations', { name: 'Institution' });
  expect(r.status).toBe(201);
  return { org: r.body, owner };
}
async function join(org, owner, role = 'member', via = app) {
  const invitation = await call(app, owner, 'POST', `/organizations/${org.id}/invitations`, { role });
  expect(invitation.status).toBe(201);
  const user = person();
  const accepted = await call(via, user, 'POST', '/organization-invitations/accept', { token: invitation.body.token });
  return { user, accepted, token: invitation.body.token };
}
const setTerms = (orgId, over, who = FINANCE) => call(app, who, 'PUT', `/finance/organizations/${orgId}/contract`, terms(over));
async function claim(orgId, owner, reference = 'INV-' + randomUUID().slice(0, 8)) {
  const r = await call(app, owner, 'POST', `/organizations/${orgId}/invoice-claims`, { reference });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}
const decide = (claimId, decision = 'verified', who = FINANCE, via = app) => call(via, who, 'POST', `/finance/invoice-claims/${claimId}/decision`, { decision, note: 'checked' });
async function activate(orgId, owner, over) {
  expect((await setTerms(orgId, over)).status).toBe(200);
  const c = await claim(orgId, owner);
  const r = await decide(c.id);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}

describe('unpaid client claims cannot activate a contract', () => {
  it('keeps the contract pending and closed to new members until finance verifies', async () => {
    const { org, owner } = await makeOrg();
    const billing = (await join(org, owner, 'billing')).user;
    expect((await setTerms(org.id)).body).toMatchObject({ state: 'pending', seat_quantity: 4, admits_new_members: false });
    const c = await claim(org.id, billing);
    expect(c.state).toBe('claimed');
    const view = (await call(app, owner, 'GET', `/organizations/${org.id}/contract`)).body;
    expect(view).toMatchObject({ state: 'pending', admits_new_members: false, activated_at: null });
    const blocked = await join(org, owner);
    expect(blocked.accepted.status).toBe(409);
    expect(blocked.accepted.body.error.code).toBe('CONTRACT_INACTIVE');
    // the invitation was not consumed by the refusal
    expect((await env.sql("SELECT count(*)::int AS n FROM organization_invitations WHERE org_id = $1 AND state = 'pending'", [org.id]))[0].n).toBe(1);
  });
  it('keeps every finance route invisible to organization members, whatever their role', async () => {
    const { org, owner } = await makeOrg();
    const admin = (await join(org, owner, 'admin')).user; const billing = (await join(org, owner, 'billing')).user;
    await setTerms(org.id, { seat_quantity: 10 });
    const c = await claim(org.id, owner);
    for (const who of [owner, admin, billing, person()]) {
      const attempts = [
        ['GET', '/finance/invoice-claims'], ['PUT', `/finance/organizations/${org.id}/contract`, terms()],
        ['POST', `/finance/invoice-claims/${c.id}/decision`, { decision: 'verified' }], ['POST', `/finance/organizations/${org.id}/contract/suspend`, { reason: 'x' }],
        ['POST', `/finance/organizations/${org.id}/contract/reinstate`], ['GET', `/finance/organizations/${org.id}/contract-audit`],
      ];
      for (const [method, url, payload] of attempts) expect((await call(app, who, method, url, payload)).status, `${method} ${url}`).toBe(404);
    }
    expect((await call(app, owner, 'GET', `/organizations/${org.id}/contract`)).body.state).toBe('pending');
    expect((await env.sql('SELECT state FROM organization_invoice_claims WHERE id = $1', [c.id]))[0].state).toBe('claimed');
  });
  it('activates only through an operator verification, and sets the seat limit to the contract', async () => {
    const { org, owner } = await makeOrg();
    const view = await activate(org.id, owner, { seat_quantity: 4 });
    expect(view).toMatchObject({ state: 'active', seat_limit: 4, seat_quantity: 4, admits_new_members: true });
    expect(view.activated_at).toBeTruthy();
    expect((await join(org, owner)).accepted.status).toBe(200);
  });
  it('refuses to verify without terms, twice, or from two replicas at once', async () => {
    const { org, owner } = await makeOrg();
    const c = await claim(org.id, owner);
    const noTerms = await decide(c.id);
    expect(noTerms.status).toBe(409); expect(noTerms.body.error.code).toBe('CONTRACT_CONFLICT');
    await setTerms(org.id);
    const results = await Promise.all([decide(c.id, 'verified', FINANCE, app), decide(c.id, 'verified', FINANCE, app2), decide(c.id, 'rejected', FINANCE, app2)]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(2);
    expect((await env.sql("SELECT count(*)::int AS n FROM organization_contract_audit WHERE org_id = $1 AND action = 'claim_decided'", [org.id]))[0].n).toBe(1);
  });
  it('rejecting a claim activates nothing and lets the reference be claimed again', async () => {
    const { org, owner } = await makeOrg();
    await setTerms(org.id);
    const c = await claim(org.id, owner, 'INV-REJECT-1');
    const dup = await call(app, owner, 'POST', `/organizations/${org.id}/invoice-claims`, { reference: 'inv-reject-1' });
    expect(dup.status).toBe(409); expect(dup.body.error.code).toBe('CONTRACT_CONFLICT');
    expect((await decide(c.id, 'rejected')).body.state).toBe('pending');
    expect((await call(app, owner, 'POST', `/organizations/${org.id}/invoice-claims`, { reference: 'INV-REJECT-1' })).status).toBe(201);
  });
});

describe('roles and private tasks', () => {
  it('lets billing see the contract and claims but never a member\'s tasks', async () => {
    const { org, owner } = await makeOrg();
    const billing = (await join(org, owner, 'billing')).user; const admin = (await join(org, owner, 'admin')).user; const member = (await join(org, owner, 'member')).user;
    await setTerms(org.id, { seat_quantity: 10 });
    await claim(org.id, billing, 'INV-ROLE-1');
    expect((await call(app, billing, 'GET', `/organizations/${org.id}/contract`)).status).toBe(200);
    expect((await call(app, billing, 'GET', `/organizations/${org.id}/invoice-claims`)).body.items).toHaveLength(1);
    expect((await call(app, admin, 'GET', `/organizations/${org.id}/contract`)).status).toBe(200);
    expect((await call(app, admin, 'GET', `/organizations/${org.id}/invoice-claims`)).status).toBe(403);
    expect((await call(app, admin, 'POST', `/organizations/${org.id}/invoice-claims`, { reference: 'INV-X' })).status).toBe(403);
    expect((await call(app, member, 'GET', `/organizations/${org.id}/contract`)).status).toBe(403);
    expect((await call(app, member, 'POST', `/organizations/${org.id}/invoice-claims`, { reference: 'INV-Y' })).status).toBe(403);
    const task = (await call(app, member, 'POST', '/tasks', { title: 'Private to the member' })).body;
    for (const who of [billing, admin, owner]) {
      expect((await call(app, who, 'GET', `/tasks/${task.id}`)).status).toBe(404);
      expect(JSON.stringify((await call(app, who, 'GET', '/tasks')).body)).not.toContain('Private to the member');
    }
    const everything = JSON.stringify([(await call(app, billing, 'GET', `/organizations/${org.id}/contract`)).body, (await call(app, billing, 'GET', `/organizations/${org.id}/invoice-claims`)).body, (await call(app, owner, 'GET', `/organizations/${org.id}/members`)).body]);
    expect(everything).not.toContain('Private to the member');
  });
  it('answers another tenant\'s contract exactly like a missing one', async () => {
    const a = await makeOrg(); const b = await makeOrg();
    const foreign = await call(app, a.owner, 'GET', `/organizations/${b.org.id}/contract`);
    const fake = await call(app, a.owner, 'GET', `/organizations/${randomUUID()}/contract`);
    expect(foreign.status).toBe(404);
    expect({ ...foreign.body.error, requestId: 0 }).toEqual({ ...fake.body.error, requestId: 0 });
    expect((await call(app, a.owner, 'POST', `/organizations/${b.org.id}/invoice-claims`, { reference: 'INV-FOREIGN' })).status).toBe(404);
  });
});

describe('seat changes respect the contract quantity', () => {
  it('caps the organization seat limit at the quantity and keeps the last-seat race safe', async () => {
    const { org, owner } = await makeOrg();
    await activate(org.id, owner, { seat_quantity: 3 });
    const over = await call(app, owner, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 4 });
    expect(over.status).toBe(409); expect(over.body.error.code).toBe('SEAT_LIMIT_REACHED');
    expect((await call(app, owner, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 2 })).body.seat_limit).toBe(2);
    expect((await call(app, owner, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 3 })).body.seat_limit).toBe(3);
    const tokens = [];
    for (let i = 0; i < 6; i += 1) tokens.push((await call(app, owner, 'POST', `/organizations/${org.id}/invitations`, { role: 'member' })).body.token);
    const results = await Promise.all(tokens.map((token, i) => call(i % 2 ? app2 : app, person(), 'POST', '/organization-invitations/accept', { token })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(2); // 3 seats, the owner holds one
    expect((await env.sql('SELECT count(*)::int AS n FROM organization_members WHERE org_id = $1', [org.id]))[0].n).toBe(3);
  });
  it('lets finance lower the quantity only to the members seated, and lowers the limit with it', async () => {
    const { org, owner } = await makeOrg();
    await activate(org.id, owner, { seat_quantity: 6 });
    await join(org, owner); await join(org, owner);
    const tooLow = await setTerms(org.id, { seat_quantity: 2 });
    expect(tooLow.status).toBe(409); expect(tooLow.body.error.code).toBe('SEAT_LIMIT_REACHED');
    const lowered = await setTerms(org.id, { seat_quantity: 3 });
    expect(lowered.body).toMatchObject({ seat_quantity: 3, seat_limit: 3, seats_used: 3, state: 'active' });
    const raised = await setTerms(org.id, { seat_quantity: 8 });
    expect(raised.body).toMatchObject({ seat_quantity: 8, seat_limit: 3 }); // the organization raises its own limit up to the quantity
    expect((await call(app, owner, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 8 })).status).toBe(200);
  });
  it('lets billing change seats within the quantity, and nobody else but the owner', async () => {
    const { org, owner } = await makeOrg();
    const billing = (await join(org, owner, 'billing')).user; // join before the contract so the organization is open
    await activate(org.id, owner, { seat_quantity: 5 });
    expect((await call(app, billing, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 4 })).status).toBe(200);
    expect((await call(app, billing, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 6 })).status).toBe(409);
  });
});

describe('expiry and grace', () => {
  const shift = (orgId, endsAgoDays, graceDays = 14) => env.sql(`UPDATE organization_contracts SET starts_at = now() - interval '400 days', ends_at = now() - make_interval(days => $2), grace_days = $3 WHERE org_id = $1`, [orgId, endsAgoDays, graceDays]);
  it('reports days to the end for an active contract', async () => {
    const { org, owner } = await makeOrg();
    await activate(org.id, owner, { ends_at: new Date(Date.now() + 10 * DAY + 3_600_000).toISOString() });
    const view = (await call(app, owner, 'GET', `/organizations/${org.id}/contract`)).body;
    expect(view).toMatchObject({ state: 'active', days_to_end: 11, days_to_grace_end: 25 });
    expect(new Date(view.grace_ends_at).getTime() - new Date(view.ends_at).getTime()).toBe(14 * DAY);
  });
  it('moves to grace after the end date: still licensed, days counted from the grace end', async () => {
    const { org, owner } = await makeOrg();
    await activate(org.id, owner);
    await shift(org.id, 2);
    const view = (await call(app, owner, 'GET', `/organizations/${org.id}/contract`)).body;
    expect(view).toMatchObject({ state: 'grace', admits_new_members: true });
    expect(view.days_to_end).toBeLessThanOrEqual(-2); expect(view.days_to_grace_end).toBe(12);
    expect((await join(org, owner)).accepted.status).toBe(200);
  });
  it('is expired after grace: no new members, existing members and reads still work', async () => {
    const { org, owner } = await makeOrg();
    const member = (await join(org, owner)).user;
    await activate(org.id, owner);
    await shift(org.id, 20);
    const view = (await call(app, owner, 'GET', `/organizations/${org.id}/contract`)).body;
    expect(view).toMatchObject({ state: 'expired', admits_new_members: false, days_to_grace_end: -6 });
    const late = await join(org, owner);
    expect(late.accepted.status).toBe(409); expect(late.accepted.body.error.code).toBe('CONTRACT_INACTIVE');
    expect((await call(app, member, 'GET', `/organizations/${org.id}`)).status).toBe(200);
    expect((await call(app, member, 'POST', '/tasks', { title: 'Still free to use' })).status).toBe(201);
    // zero grace days: expired the moment the term ends
    await shift(org.id, 1, 0);
    expect((await call(app, owner, 'GET', `/organizations/${org.id}/contract`)).body.state).toBe('expired');
  });
  it('renews only with new terms and a verified invoice', async () => {
    const { org, owner } = await makeOrg();
    await activate(org.id, owner);
    await shift(org.id, 30);
    const stale = await claim(org.id, owner);
    const refused = await decide(stale.id);
    expect(refused.status).toBe(409); expect(refused.body.error.code).toBe('CONTRACT_CONFLICT');
    await setTerms(org.id, { ends_at: new Date(Date.now() + 365 * DAY).toISOString() });
    expect((await decide(stale.id)).body.state).toBe('active');
  });
  it('shows a future start as pending even after activation', async () => {
    const { org, owner } = await makeOrg();
    await activate(org.id, owner);
    await setTerms(org.id, { starts_at: new Date(Date.now() + 5 * DAY).toISOString(), ends_at: new Date(Date.now() + 60 * DAY).toISOString() });
    expect((await call(app, owner, 'GET', `/organizations/${org.id}/contract`)).body.state).toBe('pending');
  });
});

describe('suspension and the audit', () => {
  it('suspends, blocks new members, keeps existing ones, and needs a reinstatement', async () => {
    const { org, owner } = await makeOrg();
    const c0 = await claim(org.id, owner);
    await setTerms(org.id);
    await decide(c0.id);
    const member = (await join(org, owner)).user;
    const suspended = await call(app, FINANCE, 'POST', `/finance/organizations/${org.id}/contract/suspend`, { reason: 'Invoice disputed' });
    expect(suspended.body).toMatchObject({ state: 'suspended', admits_new_members: false });
    expect((await call(app, FINANCE, 'POST', `/finance/organizations/${org.id}/contract/suspend`, { reason: 'again' })).status).toBe(409);
    const blocked = await join(org, owner);
    expect(blocked.accepted.body.error.code).toBe('CONTRACT_INACTIVE');
    expect((await call(app, member, 'GET', `/organizations/${org.id}`)).status).toBe(200);
    const c1 = await claim(org.id, owner);
    expect((await decide(c1.id)).status).toBe(409); // cannot reactivate by paying while suspended: reinstate first
    expect((await call(app, FINANCE, 'POST', `/finance/organizations/${org.id}/contract/reinstate`)).body.state).toBe('active');
    expect((await call(app, FINANCE, 'POST', `/finance/organizations/${org.id}/contract/reinstate`)).status).toBe(409);
    expect((await call(app, blocked.user, 'POST', '/organization-invitations/accept', { token: blocked.token })).status).toBe(200); // the same invitation works now
  });
  it('writes an ordered audit of finance decisions and keeps it append-only', async () => {
    const { org, owner } = await makeOrg();
    await activate(org.id, owner);
    await call(app, FINANCE, 'POST', `/finance/organizations/${org.id}/contract/suspend`, { reason: 'Audit check' });
    await call(app, FINANCE, 'POST', `/finance/organizations/${org.id}/contract/reinstate`);
    const audit = (await call(app, FINANCE, 'GET', `/finance/organizations/${org.id}/contract-audit`)).body.items;
    expect(audit.map((e) => e.action)).toEqual(['terms_set', 'claim_decided', 'activated', 'suspended', 'reinstated']);
    expect(audit[3].summary).toContain('Audit check');
    expect(JSON.stringify(audit)).not.toContain(FINANCE);
    await expect(env.sql("UPDATE organization_contract_audit SET action = 'suspended' WHERE org_id = $1", [org.id])).rejects.toMatchObject({ code: 'P0695' });
    await expect(env.sql('DELETE FROM organization_contract_audit WHERE org_id = $1', [org.id])).rejects.toMatchObject({ code: 'P0695' });
    // erasing the operator's account clears only the actor id; the record stays
    await env.sql('DELETE FROM user_profiles WHERE owner_id = $1', [FINANCE]);
    expect((await env.sql('SELECT count(*)::int AS n, count(actor)::int AS actors FROM organization_contract_audit WHERE org_id = $1', [org.id]))[0]).toEqual({ n: 5, actors: 0 });
  });
  it('lists open claims for finance and keeps a claimer\'s erasure from breaking the claim', async () => {
    const { org, owner } = await makeOrg();
    await join(org, owner, 'admin'); // an organization with nobody left is deleted with its claims; this one survives its owner
    const c = await claim(org.id, owner, 'INV-ERASE-1');
    expect((await call(app, FINANCE, 'GET', '/finance/invoice-claims')).body.items.map((i) => i.id)).toContain(c.id);
    await env.sql('DELETE FROM user_profiles WHERE owner_id = $1', [owner]);
    expect((await env.sql('SELECT claimed_by FROM organization_invoice_claims WHERE id = $1', [c.id]))[0].claimed_by).toBeNull();
  });
});
