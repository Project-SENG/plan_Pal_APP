// DC-071 through the real HTTP routes: funding context on the paid routes, the aggregate report and export (access control and privacy),
// the finance caps route, and departure with private tasks. Two replicas on one scratch database. Providers are fakes. No network, no secrets.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { as, caps, createOrgEnv, FINANCE, multipartAudio, REQUEST_MICROS, subscribe, wav } from './helpers.mjs';

let env;
beforeAll(async () => { env = await createOrgEnv(); }, 180000);
afterAll(async () => { env?.quiet(); await env?.drop(); });
beforeEach(async () => { await env.reset(); });

const OUTPUT = { kind: 'output', text: 'not json', usage: { inputTokens: 50, outputTokens: 10 } };
const interpreter = (answer = OUTPUT) => { const seen = []; return { seen, async interpret(request) { seen.push(request.input); return answer; } }; };
const transcriber = () => { const seen = []; return { seen, async transcribe(request) { seen.push(request.audio.length); return { kind: 'output', text: 'hello', usage: { inputTokens: 0, outputTokens: 0 } }; } }; };
const n = async (text, params) => Number((await env.sql(text, params))[0].n);

const command = (app, owner, orgId, text = 'Add buy bread tomorrow') => app.inject({
  method: 'POST', url: '/api/v1/commands/interpret', headers: as(owner), payload: { text, ...(orgId === undefined ? {} : { funding_organization_id: orgId }) },
});
const upload = async (app, owner, orgId) => {
  const { payload, headers } = await multipartAudio(wav(2));
  return app.inject({ method: 'POST', url: '/api/v1/transcriptions', headers: { ...headers, ...as(owner), ...(orgId === undefined ? {} : { 'x-funding-organization': orgId }) }, payload });
};
const get = (app, owner, path) => app.inject({ method: 'GET', url: `/api/v1${path}`, headers: as(owner) });
const createTask = (app, owner, title, notes = '') => app.inject({ method: 'POST', url: '/api/v1/tasks', headers: { ...as(owner), 'idempotency-key': randomUUID() }, payload: { title, notes } });

describe('funding context on the paid routes', () => {
  it('a Free member names the organization: the call is funded by it, and only by it', async () => {
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    const provider = interpreter();
    const app = env.app(0, { commands: provider });
    const member = org.people[1];
    const response = await command(app, member, org.id);
    expect(response.statusCode).toBe(200);
    expect(provider.seen).toHaveLength(1);
    expect(await n("SELECT count(*) AS n FROM org_budget_spend WHERE org_id = $1", [org.id])).toBe(1);
    expect(await n('SELECT count(*) AS n FROM plan_usage_ledger')).toBe(0);
    expect(await n("SELECT count(*) AS n FROM budget_reservation WHERE class = 'org' AND state = 'committed'")).toBe(1);
    await app.close();
  });

  it('without a funding context the same Free member is personal: refused by the personal plan, the organization is never charged', async () => {
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    const provider = interpreter();
    const app = env.app(0, { commands: provider });
    const response = await command(app, org.people[1]);
    expect(response.statusCode).toBe(429);
    expect(response.json().error.code).toBe('QUOTA_EXHAUSTED');
    expect(provider.seen).toHaveLength(0);
    expect(await n('SELECT count(*) AS n FROM org_budget_period')).toBe(0);
    await app.close();
  });

  it('a paying member who names the organization is charged to the organization and not to the personal plan', async () => {
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    const member = org.people[1];
    await subscribe(env.sql, member);
    const app = env.app(0, { commands: interpreter() });
    expect((await command(app, member, org.id)).statusCode).toBe(200);
    expect(await n('SELECT count(*) AS n FROM plan_usage_ledger WHERE owner_id = $1', [member])).toBe(0);
    expect((await command(app, member)).statusCode).toBe(200); // and a personal call is charged to the plan
    expect(await n('SELECT count(*) AS n FROM plan_usage_ledger WHERE owner_id = $1', [member])).toBe(1);
    expect(await n('SELECT count(*) AS n FROM org_budget_spend')).toBe(1);
    await app.close();
  });

  it('refusals use the shared envelope: 403 FORBIDDEN for a stranger, 403 ORG_FUNDING_SUSPENDED, 429 QUOTA_EXHAUSTED with reset_at, 422 for a malformed id', async () => {
    const org = await env.org(['owner', 'member']);
    const member = org.people[1];
    const provider = interpreter();
    const app = env.app(0, { commands: provider });
    await env.fund(org.id);
    const stranger = await command(app, randomUUID(), org.id);
    expect(stranger.statusCode).toBe(403);
    expect(stranger.json().error.code).toBe('FORBIDDEN');
    expect((await command(app, member, 'not-a-uuid')).statusCode).toBe(422);
    await env.fund(org.id, { state: 'suspended' });
    const suspended = await command(app, member, org.id);
    expect(suspended.statusCode).toBe(403);
    expect(suspended.json().error.code).toBe('ORG_FUNDING_SUSPENDED');
    await env.fund(org.id, { org: caps({ day_micros: 0 }) });
    const spent = await command(app, member, org.id);
    expect(spent.statusCode).toBe(429);
    expect(spent.json().error.code).toBe('QUOTA_EXHAUSTED');
    expect(spent.json().error.reset_at).toMatch(/Z$/);
    expect(spent.json().error.message).toMatch(/organization/i);
    expect(provider.seen).toHaveLength(0); // no provider call for any refusal
    await app.close();
  });

  it('the voice route takes the funding context from the x-funding-organization header', async () => {
    const org = await env.org(['owner', 'member']);
    await env.fund(org.id);
    const member = org.people[1];
    const provider = transcriber();
    const app = env.app(0, { voice: provider });
    expect((await upload(app, member)).statusCode).toBe(429); // Free and personal
    expect((await upload(app, member, org.id)).statusCode).toBe(200);
    expect(await n("SELECT count(*) AS n FROM org_budget_spend WHERE feature = 'voice'")).toBe(1);
    expect((await upload(app, member, 'nope')).statusCode).toBe(422);
    expect((await upload(app, randomUUID(), org.id)).statusCode).toBe(403);
    await app.close();
  });
});

describe('aggregate report: access control', () => {
  it('owner, admin and billing read it; a plain member gets 403; a non-member gets 404 exactly like a missing organization', async () => {
    const org = await env.org(['owner', 'admin', 'billing', 'member']);
    await env.fund(org.id);
    const app = env.app(0);
    const [owner, admin, billing, member] = org.people;
    for (const person of [owner, admin, billing]) {
      for (const path of [`/organizations/${org.id}/budget`, `/organizations/${org.id}/budget/export`]) expect((await get(app, person, path)).statusCode, `${path}`).toBe(200);
    }
    for (const path of [`/organizations/${org.id}/budget`, `/organizations/${org.id}/budget/export`]) {
      expect((await get(app, member, path)).statusCode).toBe(403);
      const stranger = await get(app, randomUUID(), path);
      const missing = await get(app, owner, path.replace(org.id, randomUUID()));
      expect(stranger.statusCode).toBe(404);
      expect(stranger.json().error.code).toBe(missing.json().error.code);
    }
    await app.close();
  });

  it('every member reads only its own seat; two members see different numbers; a stranger gets 404', async () => {
    const org = await env.org(['owner', 'member', 'member']);
    await env.fund(org.id);
    const [owner, one, two] = org.people;
    const app = env.app(0, { commands: interpreter() });
    expect((await command(app, one, org.id)).statusCode).toBe(200);
    expect((await command(app, one, org.id)).statusCode).toBe(200);
    expect((await command(app, two, org.id)).statusCode).toBe(200);
    const mineOne = (await get(app, one, `/organizations/${org.id}/budget/me`)).json();
    const mineTwo = (await get(app, two, `/organizations/${org.id}/budget/me`)).json();
    const mineOwner = (await get(app, owner, `/organizations/${org.id}/budget/me`)).json();
    expect(mineOne.day.operations).toBe(2);
    expect(mineTwo.day.operations).toBe(1);
    expect(mineOwner.day.operations).toBe(0);
    expect(mineOwner.seat_label).toBeNull();
    expect(new Set([mineOne.seat_label, mineTwo.seat_label]).size).toBe(2);
    expect((await get(app, randomUUID(), `/organizations/${org.id}/budget/me`)).statusCode).toBe(404);
    await app.close();
  });

  it('the report carries totals per period and per seat, the caps and what remains', async () => {
    const org = await env.org(['owner', 'member', 'member']);
    await env.fund(org.id, { org: caps({ day_micros: 10 * REQUEST_MICROS }), seat: caps({ day_micros: 4 * REQUEST_MICROS }) });
    const [owner, one, two] = org.people;
    const app = env.app(0, { commands: interpreter() });
    await command(app, one, org.id); await command(app, one, org.id); await command(app, two, org.id);
    const report = (await get(app, owner, `/organizations/${org.id}/budget`)).json();
    expect(report).toMatchObject({ assumed: true, funding_state: 'active', accepts_funded_calls: true, org_caps: { day_micros: 10 * REQUEST_MICROS }, seat_caps: { day_micros: 4 * REQUEST_MICROS } });
    expect(report.day.usage.operations).toBe(3);
    expect(report.day.usage.remaining_micros).toBe(10 * REQUEST_MICROS - report.day.usage.spent_micros);
    expect(report.seats).toHaveLength(2);
    expect(report.seats.map((seat) => seat.day.operations).sort()).toEqual([1, 2]);
    expect(report.seats.every((seat) => seat.active)).toBe(true);
    expect(report.month.usage.spent_micros).toBe(report.day.usage.spent_micros);
    expect(report.history[0].operations).toBe(3);
    expect(Object.keys(report.seats[0]).sort()).toEqual(['active', 'day', 'month', 'seat_label']); // a pseudonymous label, no person id
    await env.sql('DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2', [org.id, two]);
    const after = (await get(app, owner, `/organizations/${org.id}/budget`)).json();
    expect(after.seats.filter((seat) => !seat.active)).toHaveLength(1); // the departed seat is still in the history
    expect(after.day.usage.operations).toBe(3);
    await app.close();
  });

  it('an organization with no budget row reports not_configured and accepts no funded calls', async () => {
    const org = await env.org(['owner', 'member']);
    const app = env.app(0);
    const report = (await get(app, org.people[0], `/organizations/${org.id}/budget`)).json();
    expect(report).toMatchObject({ funding_state: 'not_configured', accepts_funded_calls: false, org_caps: null, seat_caps: null, seats: [] });
    await app.close();
  });
});

describe('privacy: the export and the report contain no task text and no person', () => {
  it('scans every response and every organization table for task titles, notes, command text and account ids planted by the members', async () => {
    const org = await env.org(['owner', 'admin', 'member', 'member']);
    await env.fund(org.id);
    const [owner, admin, one, two] = org.people;
    const provider = interpreter();
    const app = env.app(0, { commands: provider, voice: transcriber() });
    const secrets = ['ZEBRA-TITLE-4471', 'QUOKKA-NOTES-9082', 'OKAPI-COMMAND-3310', 'LEMUR-NOTES-5517'];
    expect((await createTask(app, one, secrets[0], secrets[1])).statusCode).toBe(201);
    expect((await createTask(app, two, 'Plain title', secrets[3])).statusCode).toBe(201);
    expect((await command(app, one, org.id, `Remind me about ${secrets[2]}`)).statusCode).toBe(200);
    expect((await upload(app, two, org.id)).statusCode).toBe(200);
    expect((await command(app, two, org.id, `Add ${secrets[2]} again`)).statusCode).toBe(200);
    expect(provider.seen.some((text) => JSON.stringify(text).includes(secrets[2]))).toBe(true); // the text really went to the (fake) provider, so the scan is meaningful

    const bodies = [];
    for (const person of [owner, admin]) {
      for (const path of ['budget', 'budget/export']) bodies.push((await get(app, person, `/organizations/${org.id}/${path}`)).body);
    }
    for (const person of org.people) bodies.push((await get(app, person, `/organizations/${org.id}/budget/me`)).body);
    const exported = (await get(app, owner, `/organizations/${org.id}/budget/export`)).json();
    expect(exported.rows.length).toBeGreaterThan(0);
    expect(exported.rows.every((row) => Object.keys(row).sort().join() === 'operations,period_kind,period_start,seat_label,spent_micros,spent_tokens')).toBe(true);

    // org_budget_seats is the one table that links a seat to its person (cleared on erasure, never returned by any route); budgets.test.mjs pins that.
    const tables = ['org_budgets', 'org_budget_period', 'org_budget_seat_period', 'org_budget_reservation', 'org_budget_spend'];
    for (const table of tables) bodies.push(JSON.stringify(await env.sql(`SELECT * FROM ${table}`)));
    const haystack = bodies.join('\n');
    for (const secret of secrets) expect(haystack, secret).not.toContain(secret);
    for (const person of org.people) expect(haystack, 'account id').not.toContain(person);
    for (const text of ['Remind me about', 'Plain title', 'hello']) expect(haystack).not.toContain(text);
    await app.close();
  });
});

describe('finance sets the caps; an organization cannot raise its own', () => {
  it('only a finance operator reaches the route; everybody else gets 404', async () => {
    const org = await env.org(['owner', 'member']);
    const app = env.app(0);
    const body = { funding_state: 'active', org_caps: caps(), seat_caps: caps({ day_micros: 1000 }) };
    const put = (who, payload = body, id = org.id) => app.inject({ method: 'PUT', url: `/api/v1/finance/organizations/${id}/budget`, headers: as(who), payload });
    expect((await put(org.people[0])).statusCode).toBe(404); // even the owner of the organization
    expect((await put(randomUUID())).statusCode).toBe(404);
    const done = await put(FINANCE);
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ organization_id: org.id, assumed: true, approved: false, seat_caps: { day_micros: 1000 } });
    expect((await put(FINANCE, body, randomUUID())).statusCode).toBe(404);
    expect((await put(FINANCE, { ...body, org_caps: { ...caps(), day_micros: -1 } })).statusCode).toBe(422);
    expect((await put(FINANCE, { ...body, funding_state: 'suspended' })).statusCode).toBe(422); // a suspension needs a reason
    expect((await put(FINANCE, { ...body, funding_state: 'suspended', suspended_reason: 'invoice disputed (fixture)' })).statusCode).toBe(200);
    const report = (await get(app, org.people[0], `/organizations/${org.id}/budget`)).json();
    expect(report).toMatchObject({ funding_state: 'suspended', accepts_funded_calls: false });
    await app.close();
  });

  it('the caps the route sets are the caps the reservation enforces, and a suspension takes effect on the next call', async () => {
    const org = await env.org(['owner', 'member']);
    const provider = interpreter();
    const app = env.app(0, { commands: provider });
    const put = (payload) => app.inject({ method: 'PUT', url: `/api/v1/finance/organizations/${org.id}/budget`, headers: as(FINANCE), payload });
    expect((await command(app, org.people[1], org.id)).statusCode).toBe(403); // no budget yet: nothing is funded
    await put({ funding_state: 'active', org_caps: caps(), seat_caps: caps() });
    expect((await command(app, org.people[1], org.id)).statusCode).toBe(200);
    await put({ funding_state: 'suspended', suspended_reason: 'contract on hold (fixture)', org_caps: caps(), seat_caps: caps() });
    expect((await command(app, org.people[1], org.id)).json().error.code).toBe('ORG_FUNDING_SUSPENDED');
    await put({ funding_state: 'active', org_caps: caps(), seat_caps: caps() }); // reinstated
    expect((await command(app, org.people[1], org.id)).statusCode).toBe(200);
    await app.close();
  });
});

describe('departure keeps private tasks and Free basic access, and ends organization-funded AI', () => {
  it('after leaving: tasks stay readable by their owner, Free basic features keep working, funded AI is refused, nothing personal is charged', async () => {
    const org = await env.org(['owner', 'member', 'member']);
    await env.fund(org.id);
    const [owner, leaver, stayer] = org.people;
    const app = env.app(0, { commands: interpreter() });
    const created = await createTask(app, leaver, 'Private thesis outline', 'Only for me');
    expect(created.statusCode).toBe(201);
    const stayerTask = await createTask(app, stayer, 'Stayer task');
    expect(stayerTask.statusCode).toBe(201);
    expect((await command(app, leaver, org.id)).statusCode).toBe(200);

    const left = await app.inject({ method: 'DELETE', url: `/api/v1/organizations/${org.id}/members/${leaver}`, headers: as(leaver) });
    expect(left.statusCode).toBe(204);

    const refused = await command(app, leaver, org.id);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe('FORBIDDEN');
    // private tasks stay untouched and readable by their owner
    const listed = (await get(app, leaver, '/tasks')).json();
    expect(listed.items.map((task) => task.title)).toContain('Private thesis outline');
    // Free basic access keeps working: new tasks can still be added and read
    expect((await createTask(app, leaver, 'Another free task')).statusCode).toBe(201);
    // the organization never held task content, and the other member's tasks are not readable through the organization
    expect((await get(app, owner, '/tasks')).json().items.map((task) => task.title)).not.toContain('Private thesis outline');
    expect(await n('SELECT count(*) AS n FROM plan_usage_ledger WHERE owner_id = $1', [leaver])).toBe(0);
    expect(await n('SELECT count(*) AS n FROM org_budget_spend WHERE org_id = $1', [org.id])).toBe(1); // the aggregate history is kept
    // a removal by an admin does the same
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/organizations/${org.id}/members/${stayer}`, headers: as(owner) })).statusCode).toBe(204);
    expect((await command(app, stayer, org.id)).statusCode).toBe(403);
    expect((await get(app, stayer, '/tasks')).json().items.map((task) => task.title)).toContain('Stayer task');
    await app.close();
  });
});
