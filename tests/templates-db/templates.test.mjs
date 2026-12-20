// DC-072 acceptance on a real, fully migrated scratch PostgreSQL database, through the real HTTP routes of two API
// replicas (two pools) that share only the database:
//   - preview shows exactly what an import creates (dates in the person's time zone) and writes nothing
//   - locked packs cannot import; malformed manifests never reach the catalog (see tests/foundation/templates.test.ts)
//   - a retry creates one task set; a confirmed separate import creates a new set
//   - imported tasks are ordinary, editable tasks
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { buildCatalog, contentHash, DEFAULT_CATALOG_DIR, loadCatalog, readLock } from '../../apps/api/src/modules/templates/catalog.ts';
import { validateManifest } from '../../apps/api/src/modules/templates/manifest.ts';
import { createScratchDatabase, dropScratchDatabase, migrate } from '../../scripts/db/dc046-lib.mjs';

const NOW = new Date('2026-11-02T06:00:00Z'); // Monday 09:00 in Istanbul
const TODAY = '2026-11-02';
const EXAM = 'cb178074-9033-4d64-8a25-2b69fb6222a8';
const WORK = '7c595442-e5e2-4dbe-b9ad-0baf428fa142';

// The shipped catalog plus one PAID pack that exists only in this test (every shipped pack is free).
const shipped = loadCatalog();
const PAID = randomUUID();
const paidPack = validateManifest({ ...shipped.byId.get(WORK).latest, id: PAID, slug: 'paid-fixture', title: 'Paid fixture pack', access: 'paid' });
const catalog = buildCatalog([...shipped.packs.flatMap((pack) => pack.versions), paidPack],
  { ...readLock(DEFAULT_CATALOG_DIR), versions: { ...readLock(DEFAULT_CATALOG_DIR).versions, 'paid-fixture@1': contentHash(paidPack) } });

let scratch, replicas, admin, apps;
const sql = async (text, params) => (await admin.query(text, params)).rows;
const identity = { async verify(ownerId) { return { ownerId, sessionId: 'dc072-session' }; } };
const shared = (database) => ({ transaction: (run) => database.transaction(run), ping: () => database.ping(), poolStats: () => database.poolStats?.(),
  ownsResource: (...a) => database.ownsResource(...a), deletionPending: (...a) => database.deletionPending(...a), async close() {} });

beforeAll(async () => {
  scratch = await createScratchDatabase('planpal_dc046');
  migrate(scratch.url);
  replicas = [new PostgresDatabase(scratch.url.href), new PostgresDatabase(scratch.url.href)];
  admin = new pg.Pool({ connectionString: scratch.url.href, max: 2 });
  apps = replicas.map((database) => createApp({ database: shared(database), identity, templates: { catalog, now: () => NOW } }));
}, 180000);
afterAll(async () => {
  await Promise.all((apps ?? []).map((app) => app.close()));
  await Promise.all((replicas ?? []).map((database) => database.close()));
  await admin?.end();
  if (scratch) await dropScratchDatabase(scratch.name);
});
beforeEach(async () => { await sql('DELETE FROM user_profiles'); });

const call = async (owner, method, url, payload, app = apps[0]) => {
  const response = await app.inject({ method, url: '/api/v1' + url, headers: { authorization: 'Bearer ' + owner }, payload });
  return { status: response.statusCode, body: response.body ? response.json() : undefined };
};
async function person(timezone = 'Europe/Istanbul') {
  const owner = randomUUID();
  expect((await call(owner, 'GET', '/me')).status).toBe(200);
  await sql('UPDATE user_profiles SET timezone = $2 WHERE owner_id = $1', [owner, timezone]);
  return owner;
}
const subscribe = (owner) => sql(`INSERT INTO store_subscriptions(platform, subscription_ref, owner_id, product_id, tier, state, auto_renew, period_end, last_event_at, last_event_id)
  VALUES ('apple', $1, $2, 'planpal.pro.monthly', 'pro', 'active', true, now() + interval '20 days', now(), $1)`, [`sub-${randomUUID()}`, owner]);
const importBody = (patch = {}) => ({ template_id: EXAM, version: 2, start_date: TODAY, list_id: null, repeat: false, idempotency_key: `k-${randomUUID()}`, ...patch });
const counts = async (owner) => (await sql(`SELECT (SELECT count(*)::int FROM tasks WHERE owner_id = $1) AS tasks,
  (SELECT count(*)::int FROM task_lists WHERE owner_id = $1 AND NOT is_inbox) AS lists, (SELECT count(*)::int FROM template_imports WHERE owner_id = $1) AS imports`, [owner]))[0];

describe('catalog and preview', () => {
  it('lists the packs, marks a paid pack locked unless the account owns it (a paid plan does not unlock it), and shows the version history', async () => {
    const free = await person();
    const list = await call(free, 'GET', '/templates');
    expect(list.status).toBe(200);
    expect(list.body.items.map((item) => item.slug)).toEqual(['exam-two-weeks', 'paid-fixture', 'study-week', 'work-project-kickoff']);
    expect(list.body.items.filter((item) => item.locked).map((item) => item.slug)).toEqual(['paid-fixture']);
    expect(list.body.items.find((item) => item.slug === 'exam-two-weeks')).toMatchObject({ version: 2, category: 'exam', access: 'free', task_count: 11, last_imported_at: null });
    const subscriber = await person();
    await subscribe(subscriber);
    expect((await call(subscriber, 'GET', '/templates')).body.items.filter((item) => item.locked).map((item) => item.slug)).toEqual(['paid-fixture']); // DC-073: a plan is not ownership
    expect(list.body.ai_allowance_notice).toMatch(/AI allowance are separate/);
    const detail = await call(free, 'GET', `/templates/${EXAM}`);
    expect(detail.body.versions.map((item) => item.version)).toEqual([2, 1]);
    expect(detail.body.tasks).toHaveLength(11);
    expect((await call(free, 'GET', `/templates/${randomUUID()}`)).status).toBe(404);
  });

  it('previews exact tasks with dates in the person\'s time zone, and writes nothing', async () => {
    const owner = await person('Europe/Istanbul');
    const preview = await call(owner, 'POST', `/templates/${EXAM}/preview`, { version: 1, start_date: TODAY });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ version: 1, start_date: TODAY, timezone: 'Europe/Istanbul', list_name: 'Exam preparation', locked: false });
    expect(preview.body.tasks).toHaveLength(10);
    expect(preview.body.tasks[0]).toEqual({ key: 'syllabus', title: 'List every topic on the syllabus', notes: 'Use the official syllabus or the lecture list. One line per topic.',
      duration_minutes: 45, due_at: '2026-11-02T15:00:00.000Z' }); // day 0, 18:00 in Istanbul (UTC+3)
    expect(preview.body.tasks.at(-1).due_at).toBe('2026-11-15T17:00:00.000Z'); // day 13, 20:00
    const ny = await person('America/New_York');
    expect((await call(ny, 'POST', `/templates/${EXAM}/preview`, { version: 1, start_date: TODAY })).body.tasks[0].due_at).toBe('2026-11-02T23:00:00.000Z');
    expect(await counts(owner)).toEqual({ tasks: 0, lists: 0, imports: 0 });
  });

  it('refuses a past start date, a date over a year ahead and an unknown version', async () => {
    const owner = await person();
    expect((await call(owner, 'POST', `/templates/${EXAM}/preview`, { version: 1, start_date: '2026-11-01' })).status).toBe(422);
    expect((await call(owner, 'POST', `/templates/${EXAM}/preview`, { version: 1, start_date: '2027-11-03' })).status).toBe(422);
    expect((await call(owner, 'POST', `/templates/${EXAM}/preview`, { version: 1, start_date: '2026-02-30' })).status).toBe(422);
    expect((await call(owner, 'POST', `/templates/${EXAM}/preview`, { version: 9, start_date: TODAY })).status).toBe(404);
    expect((await call(owner, 'POST', '/template-imports', importBody({ start_date: '2026-11-01' }))).status).toBe(422);
    expect(await counts(owner)).toEqual({ tasks: 0, lists: 0, imports: 0 });
  });
});

describe('import', () => {
  it('creates exactly the previewed tasks, in a new list, as ordinary unclassified tasks, in one transaction', async () => {
    const owner = await person();
    const preview = (await call(owner, 'POST', `/templates/${EXAM}/preview`, { version: 2, start_date: TODAY })).body;
    const created = await call(owner, 'POST', '/template-imports', importBody());
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ template_id: EXAM, slug: 'exam-two-weeks', version: 2, title: 'Exam in two weeks', start_date: TODAY, list_created: true, undone_at: null });
    const tasks = await sql(`SELECT t.title, t.notes, t.duration_minutes, t.due_at, t.list_id, l.name AS list, c.state FROM tasks t
      JOIN task_lists l ON l.id = t.list_id JOIN classifications c ON c.task_id = t.id WHERE t.owner_id = $1 AND t.id = ANY($2::uuid[]) ORDER BY t.due_at NULLS LAST, t.title`,
    [owner, created.body.task_ids]);
    expect(tasks.map((task) => [task.title, task.notes, task.duration_minutes, task.due_at?.toISOString() ?? null]).sort())
      .toEqual(preview.tasks.map((task) => [task.title, task.notes, task.duration_minutes, task.due_at]).sort());
    expect(new Set(tasks.map((task) => task.list))).toEqual(new Set(['Exam preparation']));
    expect(tasks.every((task) => task.state === 'manual_required')).toBe(true); // no AI classification queued
    expect((await sql('SELECT count(*)::int AS n FROM jobs WHERE owner_id = $1', [owner]))[0].n).toBe(0);
    expect(await counts(owner)).toEqual({ tasks: 11, lists: 1, imports: 1 });
    // The import record holds ids, the version and the content hash; no task text.
    const [record] = await sql('SELECT to_jsonb(i) AS value FROM template_imports i WHERE owner_id = $1', [owner]);
    expect(JSON.stringify(record.value)).not.toContain('syllabus');
    expect(record.value.content_sha256).toBe(catalog.byId.get(EXAM).hashes.get(2));
    const imports = await call(owner, 'GET', '/template-imports');
    expect(imports.body.items.map((item) => item.id)).toEqual([created.body.id]);
    expect((await call(owner, 'GET', '/templates')).body.items.find((item) => item.id === EXAM).last_imported_at).toBe(created.body.created_at);
  });

  it('a retry with the same key creates one task set, also when the retries race on two replicas', async () => {
    const owner = await person();
    const body = importBody();
    const first = await call(owner, 'POST', '/template-imports', body);
    const again = await call(owner, 'POST', '/template-imports', body, apps[1]);
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await counts(owner)).toEqual({ tasks: 11, lists: 1, imports: 1 });

    const racer = await person();
    const raced = importBody();
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => call(racer, 'POST', '/template-imports', raced, apps[i % 2])));
    expect(results.map((result) => result.status)).toEqual(Array(6).fill(201));
    expect(new Set(results.map((result) => result.body.id)).size).toBe(1);
    expect(await counts(racer)).toEqual({ tasks: 11, lists: 1, imports: 1 });
  });

  it('the same key with a different request is refused and creates nothing', async () => {
    const owner = await person();
    const body = importBody();
    await call(owner, 'POST', '/template-imports', body);
    const changed = await call(owner, 'POST', '/template-imports', { ...body, start_date: '2026-11-03' });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await counts(owner)).toEqual({ tasks: 11, lists: 1, imports: 1 });
  });

  it('a second import needs confirmation; once confirmed it creates a new, separate set', async () => {
    const owner = await person();
    const first = (await call(owner, 'POST', '/template-imports', importBody())).body;
    const unconfirmed = await call(owner, 'POST', '/template-imports', importBody());
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body.error.code).toBe('TEMPLATE_ALREADY_IMPORTED');
    expect(unconfirmed.body.error.message).toMatch(/already added this template on 2026-/);
    expect(await counts(owner)).toEqual({ tasks: 11, lists: 1, imports: 1 });
    const second = await call(owner, 'POST', '/template-imports', importBody({ repeat: true }));
    expect(second.status).toBe(201);
    expect(second.body.id).not.toBe(first.id);
    expect(second.body.task_ids.some((id) => first.task_ids.includes(id))).toBe(false);
    expect(second.body.list_id).not.toBe(first.list_id);
    expect((await sql('SELECT name FROM task_lists WHERE owner_id = $1 AND NOT is_inbox ORDER BY name', [owner])).map((row) => row.name))
      .toEqual(['Exam preparation', 'Exam preparation (2)']);
    expect(await counts(owner)).toEqual({ tasks: 22, lists: 2, imports: 2 });
  });

  it('two different first imports racing on two replicas without confirmation: exactly one set', async () => {
    const owner = await person();
    const results = await Promise.all([0, 1, 2, 3].map((i) => call(owner, 'POST', '/template-imports', importBody(), apps[i % 2])));
    expect(results.filter((result) => result.status === 201)).toHaveLength(1);
    expect(results.filter((result) => result.status === 409).every((result) => result.body.error.code === 'TEMPLATE_ALREADY_IMPORTED')).toBe(true);
    expect(await counts(owner)).toEqual({ tasks: 11, lists: 1, imports: 1 });
  });

  it('a locked (paid) pack cannot import without owning it, whatever the plan: refused before anything is created', async () => {
    const free = await person();
    const refused = await call(free, 'POST', '/template-imports', importBody({ template_id: PAID, version: 1 }));
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('TEMPLATE_PACK_NOT_OWNED');
    expect(refused.body.error.message).toMatch(/not unlocked on this account/);
    expect(await counts(free)).toEqual({ tasks: 0, lists: 0, imports: 0 });
    expect((await call(free, 'POST', `/templates/${PAID}/preview`, { version: 1, start_date: TODAY })).body.locked).toBe(true); // preview stays visible
    const subscriber = await person();
    await subscribe(subscriber);
    expect((await call(subscriber, 'POST', '/template-imports', importBody({ template_id: PAID, version: 1 }))).status).toBe(403); // a plan does not unlock a paid pack (DC-073)
    expect(await counts(subscriber)).toEqual({ tasks: 0, lists: 0, imports: 0 });
  });

  it('imports into an existing list; an archived list is refused and another person\'s list is not found', async () => {
    const owner = await person();
    const list = await call(owner, 'POST', '/lists', { name: 'Work' });
    const into = await call(owner, 'POST', '/template-imports', importBody({ template_id: WORK, version: 1, list_id: list.body.id }));
    expect(into.status).toBe(201);
    expect(into.body).toMatchObject({ list_id: list.body.id, list_created: false });
    expect((await sql('SELECT DISTINCT list_id FROM tasks WHERE id = ANY($1::uuid[])', [into.body.task_ids])).map((row) => row.list_id)).toEqual([list.body.id]);
    const archived = await call(owner, 'POST', '/lists', { name: 'Old' });
    await sql('UPDATE task_lists SET archived_at = now() WHERE id = $1', [archived.body.id]);
    expect((await call(owner, 'POST', '/template-imports', importBody({ list_id: archived.body.id }))).status).toBe(422);
    const stranger = await person();
    expect((await call(stranger, 'POST', '/template-imports', importBody({ list_id: list.body.id }))).status).toBe(404);
    expect(await counts(stranger)).toEqual({ tasks: 0, lists: 0, imports: 0 });
  });
});

describe('imported tasks are ordinary tasks', () => {
  it('can be edited, prioritised, completed and deleted through the normal routes', async () => {
    const owner = await person();
    const [first, second, third] = (await call(owner, 'POST', '/template-imports', importBody())).body.task_ids;
    const one = (await call(owner, 'GET', `/tasks/${first}`)).body.task;
    const edited = await call(owner, 'PATCH', `/tasks/${first}`, { expected_version: one.version, title: 'My own topic list', duration_minutes: 60, due_at: null });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ title: 'My own topic list', duration_minutes: 60, due_at: null, version: 2 });
    const two = (await call(owner, 'GET', `/tasks/${second}`)).body.task;
    expect((await call(owner, 'PATCH', `/tasks/${second}/priority`, { expected_version: two.version, quadrant: 'Q1' })).status).toBe(200);
    const prioritised = (await call(owner, 'GET', `/tasks/${second}`)).body;
    expect(prioritised.classification).toMatchObject({ quadrant: 'Q1', source: 'manual' });
    expect((await call(owner, 'PATCH', `/tasks/${second}`, { expected_version: prioritised.task.version, status: 'completed' })).body.status).toBe('completed');
    const three = (await call(owner, 'GET', `/tasks/${third}`)).body.task;
    expect((await call(owner, 'DELETE', `/tasks/${third}?expected_version=${three.version}`)).status).toBe(204);
    expect((await call(owner, 'GET', '/tasks?limit=50')).body.items).toHaveLength(10);
  });
});

describe('undo', () => {
  it('removes only untouched tasks, keeps edited ones and their list, and a repeat changes nothing', async () => {
    const owner = await person();
    const created = (await call(owner, 'POST', '/template-imports', importBody())).body;
    const [edited] = created.task_ids;
    const task = (await call(owner, 'GET', `/tasks/${edited}`)).body.task;
    await call(owner, 'PATCH', `/tasks/${edited}`, { expected_version: task.version, notes: 'mine now' });
    const undone = await call(owner, 'POST', `/template-imports/${created.id}/undo`);
    expect(undone.status).toBe(200);
    expect(undone.body).toMatchObject({ removed: 10, kept: 1 });
    expect(undone.body.import.undone_at).not.toBeNull();
    expect(await counts(owner)).toEqual({ tasks: 1, lists: 1, imports: 1 });
    expect((await call(owner, 'POST', `/template-imports/${created.id}/undo`)).body).toEqual(undone.body);
    // After an undo, importing the pack again needs no confirmation.
    expect((await call(owner, 'POST', '/template-imports', importBody())).status).toBe(201);
  });

  it('removes the list it created when nothing is left in it, and another person gets 404', async () => {
    const owner = await person();
    const created = (await call(owner, 'POST', '/template-imports', importBody({ template_id: WORK, version: 1 }))).body;
    const stranger = await person();
    expect((await call(stranger, 'POST', `/template-imports/${created.id}/undo`)).status).toBe(404);
    expect((await call(stranger, 'GET', '/template-imports')).body.items).toEqual([]);
    expect((await call(owner, 'POST', `/template-imports/${created.id}/undo`)).body).toMatchObject({ removed: 8, kept: 0 });
    expect(await counts(owner)).toEqual({ tasks: 0, lists: 0, imports: 1 });
    expect((await call(owner, 'GET', '/template-imports')).body.items[0].list_id).toBeNull(); // the record forgets the deleted list
  });
});

describe('privacy', () => {
  it('erasing the account removes its import records', async () => {
    const owner = await person();
    await call(owner, 'POST', '/template-imports', importBody());
    await sql('DELETE FROM user_profiles WHERE owner_id = $1', [owner]);
    expect((await sql('SELECT count(*)::int AS n FROM template_imports WHERE owner_id = $1', [owner]))[0].n).toBe(0);
  });
});
