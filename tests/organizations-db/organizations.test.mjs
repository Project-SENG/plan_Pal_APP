// DC-069 acceptance through the real HTTP routes on PostgreSQL, with two API replicas:
//  - cross-tenant id substitution fails
//  - expired, replayed and revoked invitations fail
//  - concurrent acceptance of the last seat activates at most one member
//  - the last owner cannot leave without a transfer
//  - the role matrix holds, and administration never reaches task content
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, createEnv, person } from './helpers.mjs';

let env, app, app2;
beforeAll(async () => { env = await createEnv(); [app, app2] = env.apps; }, 180000);
afterAll(async () => { await env?.drop(); });

async function makeOrg(owner, name = 'Team') {
  const r = await call(app, owner, 'POST', '/organizations', { name });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}
async function invite(actor, org, role = 'member', via = app) {
  const r = await call(via, actor, 'POST', `/organizations/${org.id}/invitations`, { role });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}
async function join(org, owner, role = 'member', userId = person()) {
  const inv = await invite(owner, org, role);
  const r = await call(app, userId, 'POST', '/organization-invitations/accept', { token: inv.token });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return userId;
}

describe('creation and reads', () => {
  it('creates an organization with the caller as sole owner and five seats', async () => {
    const owner = person();
    const org = await makeOrg(owner);
    expect(org).toMatchObject({ role: 'owner', seat_limit: 5, seats_used: 1 });
    expect((await call(app, owner, 'GET', '/organizations')).body.items.map((o) => o.id)).toEqual([org.id]);
    expect((await call(app, owner, 'GET', `/organizations/${org.id}/members`)).body.items).toHaveLength(1);
  });
  it('caps owned organizations and rejects bad names', async () => {
    const owner = person();
    for (let i = 0; i < 5; i += 1) await makeOrg(owner, 'Org ' + i);
    expect((await call(app, owner, 'POST', '/organizations', { name: 'Sixth' })).status).toBe(422);
    expect((await call(app, person(), 'POST', '/organizations', { name: '  ' })).status).toBe(422);
  });
});

describe('tenant isolation: ids from another organization never work', () => {
  it('answers 404 for every organization-scoped route when the caller is not a member', async () => {
    const a = person(), b = person();
    const orgA = await makeOrg(a, 'A'); const orgB = await makeOrg(b, 'B');
    const memberOfB = await join(orgB, b); const invB = (await invite(b, orgB)).invitation;
    const base = `/organizations/${orgB.id}`;
    const attempts = [
      ['GET', base], ['GET', base + '/members'], ['GET', base + '/invitations'],
      ['PATCH', `${base}/members/${memberOfB}`, { role: 'admin' }], ['DELETE', `${base}/members/${memberOfB}`],
      ['POST', base + '/invitations', { role: 'member' }], ['DELETE', `${base}/invitations/${invB.id}`],
      ['POST', base + '/ownership-transfer', { new_owner_id: a }], ['PATCH', base + '/seats', { seat_limit: 50 }],
    ];
    for (const [method, url, payload] of attempts) {
      const r = await call(app, a, method, url, payload);
      expect(r.status, method + ' ' + url).toBe(404);
    }
    expect((await call(app, b, 'GET', base + '/members')).body.items).toHaveLength(2);
    expect(orgA.id).not.toBe(orgB.id);
  });
  it('does not let an owner of A act on B\'s member or invitation by pairing them with A\'s own organization id', async () => {
    const a = person(), b = person();
    const orgA = await makeOrg(a, 'A'); const orgB = await makeOrg(b, 'B');
    const memberOfB = await join(orgB, b); const invB = (await invite(b, orgB)).invitation;
    expect((await call(app, a, 'PATCH', `/organizations/${orgA.id}/members/${memberOfB}`, { role: 'admin' })).status).toBe(404);
    expect((await call(app, a, 'DELETE', `/organizations/${orgA.id}/members/${memberOfB}`)).status).toBe(404);
    expect((await call(app, a, 'DELETE', `/organizations/${orgA.id}/invitations/${invB.id}`)).status).toBe(404);
    expect((await call(app, a, 'POST', `/organizations/${orgA.id}/ownership-transfer`, { new_owner_id: memberOfB })).status).toBe(404);
    const stillThere = await env.sql("SELECT state FROM organization_invitations WHERE id = $1", [invB.id]);
    expect(stillThere[0].state).toBe('pending');
    expect(await env.sql('SELECT 1 FROM organization_members WHERE org_id = $1 AND user_id = $2', [orgB.id, memberOfB])).toHaveLength(1);
  });
  it('answers a made-up organization exactly like another tenant\'s', async () => {
    const a = person(); const orgB = await makeOrg(person(), 'B');
    const foreign = await call(app, a, 'GET', `/organizations/${orgB.id}`);
    const fake = await call(app, a, 'GET', `/organizations/${randomUUID()}`);
    expect(foreign.status).toBe(fake.status);
    expect({ ...foreign.body.error, requestId: 0 }).toEqual({ ...fake.body.error, requestId: 0 });
  });
  it('lists only the caller\'s own organizations', async () => {
    const a = person(), b = person();
    await makeOrg(a, 'A'); await makeOrg(b, 'B');
    expect((await call(app, a, 'GET', '/organizations')).body.items).toHaveLength(1);
  });
});

describe('invitations', () => {
  it('returns the token once, stores only its hash, and never lists it', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const { invitation, token } = await invite(owner, org, 'admin');
    expect(token.length).toBeGreaterThanOrEqual(40);
    const rows = await env.sql('SELECT token_hash FROM organization_invitations WHERE id = $1', [invitation.id]);
    expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].token_hash).not.toBe(token);
    const listed = await call(app, owner, 'GET', `/organizations/${org.id}/invitations`);
    expect(JSON.stringify(listed.body)).not.toContain(token);
    expect(listed.body.items.map((i) => i.id)).toEqual([invitation.id]);
  });
  it('fails an expired invitation exactly like an unknown one', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const { invitation, token } = await invite(owner, org);
    await env.sql("UPDATE organization_invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = $1", [invitation.id]);
    const expired = await call(app, person(), 'POST', '/organization-invitations/accept', { token });
    const unknown = await call(app, person(), 'POST', '/organization-invitations/accept', { token: 'x'.repeat(43) });
    expect(expired.status).toBe(404);
    expect(expired.status).toBe(unknown.status);
    expect({ ...expired.body.error, requestId: 0 }).toEqual({ ...unknown.body.error, requestId: 0 });
    expect((await call(app, owner, 'GET', `/organizations/${org.id}/invitations`)).body.items).toHaveLength(0);
    expect(await env.sql('SELECT 1 FROM organization_members WHERE org_id = $1', [org.id])).toHaveLength(1);
  });
  it('fails a replayed invitation, including by the same person and from the other replica', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const { token } = await invite(owner, org);
    const first = person();
    expect((await call(app, first, 'POST', '/organization-invitations/accept', { token })).status).toBe(200);
    expect((await call(app2, person(), 'POST', '/organization-invitations/accept', { token })).status).toBe(404);
    expect((await call(app, first, 'POST', '/organization-invitations/accept', { token })).status).toBe(404);
    expect(await env.sql('SELECT 1 FROM organization_members WHERE org_id = $1', [org.id])).toHaveLength(2);
  });
  it('fails a revoked invitation and refuses to revoke twice', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const { invitation, token } = await invite(owner, org);
    expect((await call(app, owner, 'DELETE', `/organizations/${org.id}/invitations/${invitation.id}`)).status).toBe(204);
    expect((await call(app, owner, 'DELETE', `/organizations/${org.id}/invitations/${invitation.id}`)).status).toBe(404);
    expect((await call(app, person(), 'POST', '/organization-invitations/accept', { token })).status).toBe(404);
  });
  it('tells an existing member apart without consuming the invitation', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const { invitation, token } = await invite(owner, org);
    const r = await call(app, owner, 'POST', '/organization-invitations/accept', { token });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('ALREADY_MEMBER');
    expect((await env.sql('SELECT state FROM organization_invitations WHERE id = $1', [invitation.id]))[0].state).toBe('pending');
  });
  it('grants the invited role and never owner', async () => {
    const owner = person(); const org = await makeOrg(owner);
    expect((await call(app, owner, 'POST', `/organizations/${org.id}/invitations`, { role: 'owner' })).status).toBe(422);
    const billing = await join(org, owner, 'billing');
    expect((await call(app, owner, 'GET', `/organizations/${org.id}/members`)).body.items.find((m) => m.user_id === billing).role).toBe('billing');
  });
});

describe('seats', () => {
  it('refuses acceptance when full and keeps the invitation usable', async () => {
    const owner = person(); const org = await makeOrg(owner);
    await call(app, owner, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 2 });
    await join(org, owner);
    const { invitation, token } = await invite(owner, org);
    const late = await call(app, person(), 'POST', '/organization-invitations/accept', { token });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('SEAT_LIMIT_REACHED');
    expect((await env.sql('SELECT state FROM organization_invitations WHERE id = $1', [invitation.id]))[0].state).toBe('pending');
    await call(app, owner, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 3 });
    expect((await call(app, person(), 'POST', '/organization-invitations/accept', { token })).status).toBe(200);
  });
  it('activates at most one member when several people accept the last seat at once, across two replicas', async () => {
    const owner = person(); const org = await makeOrg(owner);
    await call(app, owner, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 2 });
    for (let round = 0; round < 5; round += 1) {
      const tokens = [];
      for (let i = 0; i < 8; i += 1) tokens.push((await invite(owner, org)).token);
      const results = await Promise.all(tokens.map((token, i) => call(i % 2 ? app2 : app, person(), 'POST', '/organization-invitations/accept', { token })));
      const ok = results.filter((r) => r.status === 200).length;
      expect(ok, JSON.stringify(results.map((r) => r.status))).toBeLessThanOrEqual(1);
      expect(results.every((r) => r.status === 200 || (r.status === 409 && r.body.error.code === 'SEAT_LIMIT_REACHED'))).toBe(true);
      const count = (await env.sql('SELECT count(*)::int AS n FROM organization_members WHERE org_id = $1', [org.id]))[0].n;
      expect(count).toBeLessThanOrEqual(2);
      // The losers' invitations stay pending, never half-accepted.
      expect((await env.sql("SELECT count(*)::int AS n FROM organization_invitations WHERE org_id = $1 AND state = 'accepted'", [org.id]))[0].n).toBe(count - 1);
      await env.sql("DELETE FROM organization_members WHERE org_id = $1 AND role = 'member'", [org.id]);
      await env.sql("DELETE FROM organization_invitations WHERE org_id = $1", [org.id]);
    }
  });
  it('lets only one of two simultaneous uses of the same token win', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const { token } = await invite(owner, org);
    const results = await Promise.all([0, 1, 2, 3].map((i) => call(i % 2 ? app2 : app, person(), 'POST', '/organization-invitations/accept', { token })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 404)).toHaveLength(3);
  });
  it('cannot shrink below the members already seated, and bounds the limit', async () => {
    const owner = person(); const org = await makeOrg(owner);
    await join(org, owner); await join(org, owner);
    const r = await call(app, owner, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 2 });
    expect(r.status).toBe(409); expect(r.body.error.code).toBe('SEAT_LIMIT_REACHED');
    expect((await call(app, owner, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 101 })).status).toBe(422);
    expect((await call(app, owner, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 3 })).body.seat_limit).toBe(3);
  });
});

describe('last owner', () => {
  it('cannot leave, be removed or be demoted until ownership is transferred', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const admin = await join(org, owner, 'admin');
    for (const r of [
      await call(app, owner, 'DELETE', `/organizations/${org.id}/members/${owner}`),
      await call(app, owner, 'PATCH', `/organizations/${org.id}/members/${owner}`, { role: 'admin' }),
    ]) { expect(r.status).toBe(409); expect(r.body.error.code).toBe('LAST_OWNER_REQUIRED'); }
    // an admin cannot remove an owner either
    expect((await call(app, admin, 'DELETE', `/organizations/${org.id}/members/${owner}`)).status).toBe(403);
    expect((await call(app, owner, 'POST', `/organizations/${org.id}/ownership-transfer`, { new_owner_id: admin })).status).toBe(200);
    expect((await call(app, owner, 'GET', `/organizations/${org.id}`)).body.role).toBe('admin');
    expect((await call(app, owner, 'DELETE', `/organizations/${org.id}/members/${owner}`)).status).toBe(204);
    expect((await call(app, admin, 'GET', `/organizations/${org.id}`)).body.role).toBe('owner');
  });
  it('keeps one owner when two owners leave at the same moment', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const second = await join(org, owner, 'member');
    await call(app, owner, 'PATCH', `/organizations/${org.id}/members/${second}`, { role: 'owner' });
    const results = await Promise.all([call(app, owner, 'DELETE', `/organizations/${org.id}/members/${owner}`), call(app2, second, 'DELETE', `/organizations/${org.id}/members/${second}`)]);
    expect(results.map((r) => r.status).sort()).toEqual([204, 409]);
    expect((await env.sql("SELECT count(*)::int AS n FROM organization_members WHERE org_id = $1 AND role = 'owner'", [org.id]))[0].n).toBe(1);
  });
  it('cannot transfer to a non-member or to yourself', async () => {
    const owner = person(); const org = await makeOrg(owner);
    expect((await call(app, owner, 'POST', `/organizations/${org.id}/ownership-transfer`, { new_owner_id: person() })).status).toBe(404);
    expect((await call(app, owner, 'POST', `/organizations/${org.id}/ownership-transfer`, { new_owner_id: owner })).status).toBe(422);
  });
  it('promotes a successor when the last owner\'s account is erased, and removes an organization nobody is left in', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const admin = await join(org, owner, 'admin'); await join(org, owner, 'member');
    await env.sql('DELETE FROM user_profiles WHERE owner_id = $1', [owner]);
    expect((await call(app, admin, 'GET', `/organizations/${org.id}`)).body.role).toBe('owner');
    const solo = person(); const soloOrg = await makeOrg(solo);
    await env.sql('DELETE FROM user_profiles WHERE owner_id = $1', [solo]);
    expect(await env.sql('SELECT 1 FROM organizations WHERE id = $1', [soloOrg.id])).toHaveLength(0);
  });
});

describe('permission matrix over HTTP', () => {
  it('lets each role do exactly what the matrix says', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const admin = await join(org, owner, 'admin'); const billing = await join(org, owner, 'billing'); const member = await join(org, owner, 'member');
    await call(app, owner, 'PATCH', `/organizations/${org.id}/seats`, { seat_limit: 20 });
    const o = (id) => `/organizations/${org.id}${id}`;
    const status = async (who, method, url, payload) => (await call(app, who, method, o(url), payload)).status;
    for (const who of [owner, admin, billing, member]) { expect(await status(who, 'GET', '')).toBe(200); expect(await status(who, 'GET', '/members')).toBe(200); }
    expect(await status(member, 'GET', '/invitations')).toBe(403);
    expect(await status(billing, 'GET', '/invitations')).toBe(403);
    expect(await status(member, 'POST', '/invitations', { role: 'member' })).toBe(403);
    expect(await status(billing, 'POST', '/invitations', { role: 'member' })).toBe(403);
    expect(await status(admin, 'POST', '/invitations', { role: 'member' })).toBe(201);
    expect(await status(admin, 'POST', '/invitations', { role: 'admin' })).toBe(403);
    expect(await status(owner, 'POST', '/invitations', { role: 'admin' })).toBe(201);
    expect(await status(member, 'PATCH', '/seats', { seat_limit: 6 })).toBe(403);
    expect(await status(admin, 'PATCH', '/seats', { seat_limit: 6 })).toBe(403);
    expect(await status(billing, 'PATCH', '/seats', { seat_limit: 7 })).toBe(200);
    expect(await status(owner, 'PATCH', '/seats', { seat_limit: 8 })).toBe(200);
    expect(await status(member, 'POST', '/ownership-transfer', { new_owner_id: admin })).toBe(403);
    expect(await status(billing, 'POST', '/ownership-transfer', { new_owner_id: billing })).toBe(403);
    expect(await status(admin, 'POST', '/ownership-transfer', { new_owner_id: admin })).toBe(403);
    expect(await status(member, 'PATCH', `/members/${billing}`, { role: 'member' })).toBe(403);
    expect(await status(member, 'DELETE', `/members/${billing}`)).toBe(403);
    expect(await status(billing, 'DELETE', `/members/${member}`)).toBe(403);
  });
  it('keeps admins below owners and other admins', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const admin = await join(org, owner, 'admin'); const admin2 = await join(org, owner, 'admin'); const member = await join(org, owner, 'member');
    const m = (id) => `/organizations/${org.id}/members/${id}`;
    expect((await call(app, admin, 'PATCH', m(member), { role: 'owner' })).status).toBe(403);
    expect((await call(app, admin, 'PATCH', m(member), { role: 'admin' })).status).toBe(403);
    expect((await call(app, admin, 'PATCH', m(admin2), { role: 'member' })).status).toBe(403);
    expect((await call(app, admin, 'PATCH', m(admin), { role: 'owner' })).status).toBe(403);
    expect((await call(app, admin, 'DELETE', m(admin2))).status).toBe(403);
    expect((await call(app, admin, 'DELETE', m(owner))).status).toBe(403);
    expect((await call(app, admin, 'PATCH', m(member), { role: 'billing' })).status).toBe(200);
    expect((await call(app, admin, 'DELETE', m(member))).status).toBe(204);
    expect((await call(app, owner, 'PATCH', m(admin2), { role: 'member' })).status).toBe(200);
  });
  it('lets any non-last-owner member leave, and a removed member loses access at once', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const member = await join(org, owner, 'member');
    expect((await call(app, member, 'DELETE', `/organizations/${org.id}/members/${member}`)).status).toBe(204);
    expect((await call(app, member, 'GET', `/organizations/${org.id}`)).status).toBe(404);
  });
});

describe('administration never reaches task content', () => {
  it('lets no organization role read or change a member\'s tasks', async () => {
    const owner = person(); const org = await makeOrg(owner);
    const admin = await join(org, owner, 'admin'); const billing = await join(org, owner, 'billing'); const member = await join(org, owner, 'member');
    const task = (await call(app, member, 'POST', '/tasks', { title: 'Private to the member' })).body;
    expect(task.id).toBeTruthy();
    for (const who of [owner, admin, billing]) {
      expect((await call(app, who, 'GET', `/tasks/${task.id}`)).status).toBe(404);
      expect((await call(app, who, 'DELETE', `/tasks/${task.id}?expected_version=1`)).status).toBe(404);
      expect(JSON.stringify((await call(app, who, 'GET', '/tasks')).body)).not.toContain('Private to the member');
    }
    for (const url of [`/organizations/${org.id}`, `/organizations/${org.id}/members`]) {
      expect(JSON.stringify((await call(app, owner, 'GET', url)).body)).not.toContain('Private to the member');
    }
    expect((await call(app, member, 'GET', `/tasks/${task.id}`)).status).toBe(200);
  });
});
