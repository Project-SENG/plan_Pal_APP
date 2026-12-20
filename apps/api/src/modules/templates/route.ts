/**
 * DC-072 routes. Browsing and previewing never write task data; importing creates ordinary, editable tasks.
 *
 *   GET  /api/v1/templates                     the catalog (latest version of each pack; `locked` for this account)
 *   GET  /api/v1/templates/{id}                one pack: its tasks and its content version history
 *   POST /api/v1/templates/{id}/preview        exactly the tasks an import would create, with dates, for a start date
 *   GET  /api/v1/template-imports              this account's imports, newest first
 *   POST /api/v1/template-imports              import one version: one transaction, idempotent by key
 *   POST /api/v1/template-imports/{id}/undo    remove the imported tasks nobody has touched yet
 *
 * Import rules:
 *   - Same idempotency key and same request: the stored import is returned, so a retry never creates a second set.
 *     Same key with a different request: 409 IDEMPOTENCY_KEY_REUSED.
 *   - A pack already imported (and not undone) needs `repeat: true`; without it: 409 TEMPLATE_ALREADY_IMPORTED,
 *     nothing created. With it, a new key creates a new, separate set.
 *   - A paid pack the account does not own (DC-073: never bought, or refunded): 403 TEMPLATE_PACK_NOT_OWNED before anything is
 *     created. Ownership is a verified, non-consumable store purchase (template-packs/); a subscription or bought AI units do not
 *     unlock a pack. A refund blocks NEW imports only: tasks already imported are never deleted or changed. Free packs are unchanged.
 *   - Imported tasks are not sent to AI classification: importing a pack never spends provider money.
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { DatabaseDependency } from '../../database.js';
import { createTask } from '../domain/tasks.js';
import { DomainError, ENSURE_PROFILE, lockProfile, missing, route, type Client } from '../domain/http.js';
import { AI_ALLOWANCE_NOTICE } from '../template-packs/disclosure.js';
import { addDays, isLocalDate, localToday, materialize, type Catalog, type Pack } from './catalog.js';
import type { Manifest } from './manifest.js';

export const MAX_START_DAYS_AHEAD = 365;

export type TemplateOptions = Readonly<{ catalog: Catalog; now?: () => Date }>;

type ImportRow = {
  id: string; template_id: string; template_version: number; start_date: string; list_id: string | null; list_created: boolean;
  task_ids: string[]; created_at: Date; undone_at: Date | null; payload_sha256: string; removed_count: number | null; kept_count: number | null;
};
const IMPORT_COLUMNS = `id, template_id, template_version, to_char(start_date, 'YYYY-MM-DD') AS start_date, list_id, list_created, task_ids,
  created_at, undone_at, payload_sha256, removed_count, kept_count`;

const notOwnedError = () => new DomainError(403, 'TEMPLATE_PACK_NOT_OWNED', 'This template pack is not unlocked on this account. Buy it, or restore your purchase. Tasks you already added stay.');
const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString());
const lower = (value: string) => value.toLowerCase();

export function registerTemplates(app: FastifyInstance, db: DatabaseDependency, options: TemplateOptions) {
  const { catalog } = options;
  const now = () => options.now?.() ?? new Date();

  const pack = (id: string): Pack => {
    const found = catalog.byId.get(lower(id));
    if (!found) throw missing();
    return found;
  };
  const version = (found: Pack, number: number): Manifest => {
    const manifest = found.versions.find((item) => item.version === number);
    if (!manifest) throw missing();
    return manifest;
  };
  const timezone = async (client: Client, owner: string) =>
    (await client.query<{ timezone: string }>('SELECT timezone FROM user_profiles WHERE owner_id = $1', [owner])).rows[0]!.timezone;
  /** DC-073: the paid packs this account owns now (a refund revokes one). A plan or AI units never appear here. */
  const owned = async (client: Client, owner: string) => new Set((await client.query<{ pack_id: string }>(
    "SELECT pack_id FROM template_pack_ownership WHERE owner_id = $1 AND status = 'owned'", [lower(owner)])).rows.map((row) => row.pack_id));
  const locked = (manifest: Manifest, packId: string, ownedPacks: ReadonlySet<string>) => manifest.access === 'paid' && !ownedPacks.has(packId);

  /** A start date the person can choose: a real date from today (their time zone) up to a year ahead. */
  const startDate = (value: string, zone: string) => {
    const today = localToday(zone, now());
    if (!isLocalDate(value) || value < today || value > addDays(today, MAX_START_DAYS_AHEAD)) {
      throw new DomainError(422, 'VALIDATION_ERROR', 'Choose a start date from today up to one year ahead.');
    }
    return value;
  };

  const importView = (row: ImportRow) => {
    const found = catalog.byId.get(row.template_id);
    const manifest = found?.versions.find((item) => item.version === row.template_version);
    return {
      id: row.id, template_id: row.template_id, slug: found?.slug ?? 'removed', version: row.template_version, title: manifest?.title ?? 'Template',
      start_date: row.start_date, list_id: row.list_id, list_created: row.list_created, task_ids: row.task_ids,
      created_at: iso(row.created_at)!, undone_at: iso(row.undone_at),
    };
  };

  route(app, db, 'GET', '/templates', 'listTemplates', 200, async (client, owner) => {
    await client.query(ENSURE_PROFILE, [owner]);
    const ownedPacks = await owned(client, owner);
    const { rows } = await client.query<{ template_id: string; last: Date }>(
      'SELECT template_id, max(created_at) AS last FROM template_imports WHERE owner_id = $1 AND undone_at IS NULL GROUP BY template_id', [owner]);
    const last = new Map(rows.map((row) => [row.template_id, row.last]));
    return { items: catalog.packs.map(({ id, slug, latest }) => ({
      id, slug, version: latest.version, title: latest.title, summary: latest.summary, category: latest.category, access: latest.access,
      locked: locked(latest, id, ownedPacks), task_count: latest.tasks.length, list_name: latest.list_name, last_imported_at: iso(last.get(id) ?? null),
    })), ai_allowance_notice: AI_ALLOWANCE_NOTICE };
  });

  route(app, db, 'GET', '/templates/:id', 'getTemplate', 200, async (client, owner, request) => {
    const found = pack((request.params as { id: string }).id);
    await client.query(ENSURE_PROFILE, [owner]);
    const { latest } = found;
    return {
      id: found.id, slug: found.slug, version: latest.version, title: latest.title, summary: latest.summary, category: latest.category,
      access: latest.access, locked: locked(latest, found.id, await owned(client, owner)), list_name: latest.list_name, tasks: latest.tasks,
      versions: [...found.versions].reverse().map((item) => ({ version: item.version, published: item.published, changes: item.changes })),
    };
  });

  route(app, db, 'POST', '/templates/:id/preview', 'previewTemplate', 200, async (client, owner, request) => {
    const body = request.body as { version: number; start_date: string };
    const found = pack((request.params as { id: string }).id);
    const manifest = version(found, body.version);
    await client.query(ENSURE_PROFILE, [owner]);
    const zone = await timezone(client, owner);
    const start = startDate(body.start_date, zone);
    return {
      template_id: found.id, version: manifest.version, title: manifest.title, start_date: start, timezone: zone, list_name: manifest.list_name,
      locked: locked(manifest, found.id, await owned(client, owner)), tasks: materialize(manifest, start, zone),
    };
  });

  route(app, db, 'GET', '/template-imports', 'listTemplateImports', 200, async (client, owner) => {
    const { rows } = await client.query<ImportRow>(`SELECT ${IMPORT_COLUMNS} FROM template_imports WHERE owner_id = $1 ORDER BY created_at DESC, id LIMIT 50`, [owner]);
    return { items: rows.map(importView) };
  });

  route(app, db, 'POST', '/template-imports', 'importTemplate', 201, async (client, owner, request) => {
    const body = request.body as { template_id: string; version: number; start_date: string; list_id?: string | null; repeat?: boolean; idempotency_key: string };
    const templateId = lower(body.template_id);
    const listId = body.list_id ? lower(body.list_id) : null;
    const repeat = body.repeat ?? false;
    // The profile lock serializes every import of this person, so a retry and a parallel second import cannot both create a set.
    await lockProfile(client, owner);
    const payload = createHash('sha256').update(JSON.stringify(['importTemplate', templateId, body.version, body.start_date, listId, repeat])).digest('hex');
    const prior = (await client.query<ImportRow>(`SELECT ${IMPORT_COLUMNS} FROM template_imports WHERE owner_id = $1 AND idempotency_key = $2`, [owner, body.idempotency_key])).rows[0];
    if (prior) {
      if (prior.payload_sha256 !== payload) throw new DomainError(409, 'IDEMPOTENCY_KEY_REUSED', 'Use a new key for a different request.');
      return importView(prior); // a retry after a lost answer: the same set, nothing new
    }

    const found = pack(templateId);
    const manifest = version(found, body.version);
    if (locked(manifest, found.id, await owned(client, owner))) throw notOwnedError();
    const zone = await timezone(client, owner);
    const start = startDate(body.start_date, zone);

    const earlier = (await client.query<{ created_at: Date }>(
      'SELECT created_at FROM template_imports WHERE owner_id = $1 AND template_id = $2 AND undone_at IS NULL ORDER BY created_at DESC LIMIT 1', [owner, found.id])).rows[0];
    if (earlier && !repeat) {
      throw new DomainError(409, 'TEMPLATE_ALREADY_IMPORTED', `You already added this template on ${iso(earlier.created_at)!.slice(0, 10)}. Confirm to add a separate copy.`);
    }

    let targetList = listId;
    let listCreated = false;
    if (targetList) {
      const list = (await client.query<{ archived_at: Date | null }>('SELECT archived_at FROM task_lists WHERE owner_id = $1 AND id = $2 FOR UPDATE', [owner, targetList])).rows[0];
      if (!list) throw missing();
      if (list.archived_at) throw new DomainError(422, 'VALIDATION_ERROR', 'This list is archived. Choose another list.');
    } else {
      targetList = await createList(client, owner, manifest.list_name);
      listCreated = true;
    }

    const taskIds: string[] = [];
    for (const planned of materialize(manifest, start, zone)) {
      // No classify hook: imported tasks start unclassified and never queue paid AI work.
      const task = await createTask(client, owner, {
        title: planned.title, notes: planned.notes, duration_minutes: planned.duration_minutes, due_at: planned.due_at, list_id: targetList,
      }) as { id: string };
      taskIds.push(task.id);
    }
    const { rows } = await client.query<ImportRow>(`
      INSERT INTO template_imports(owner_id, template_id, template_version, content_sha256, start_date, list_id, list_created, task_ids, idempotency_key, payload_sha256)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${IMPORT_COLUMNS}`,
    [owner, found.id, manifest.version, found.hashes.get(manifest.version), start, targetList, listCreated, taskIds, body.idempotency_key, payload]);
    return importView(rows[0]!);
  });

  route(app, db, 'POST', '/template-imports/:id/undo', 'undoTemplateImport', 200, async (client, owner, request) => {
    const id = lower((request.params as { id: string }).id);
    await lockProfile(client, owner);
    const row = (await client.query<ImportRow>(`SELECT ${IMPORT_COLUMNS} FROM template_imports WHERE owner_id = $1 AND id = $2 FOR UPDATE`, [owner, id])).rows[0];
    if (!row) throw missing();
    if (row.undone_at) return { import: importView(row), removed: row.removed_count ?? 0, kept: row.kept_count ?? 0 }; // a repeated undo changes nothing
    // Only tasks nobody has touched: never edited, still open, not scheduled, no priority set. Everything else stays.
    const removed = await client.query(`
      DELETE FROM tasks t WHERE t.owner_id = $1 AND t.id = ANY($2::uuid[]) AND t.version = 1 AND t.status = 'open'
        AND NOT EXISTS (SELECT 1 FROM schedule_blocks b WHERE b.owner_id = t.owner_id AND b.task_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM classifications c WHERE c.owner_id = t.owner_id AND c.task_id = t.id AND c.state <> 'manual_required')`,
    [owner, row.task_ids]);
    const kept = Number((await client.query<{ n: number }>('SELECT count(*)::int AS n FROM tasks WHERE owner_id = $1 AND id = ANY($2::uuid[])', [owner, row.task_ids])).rows[0]!.n);
    if (row.list_created && row.list_id) {
      // A list the import created goes too, but only when nothing is left in it.
      await client.query(`DELETE FROM task_lists l WHERE l.owner_id = $1 AND l.id = $2 AND NOT l.is_inbox
        AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.owner_id = l.owner_id AND t.list_id = l.id)`, [owner, row.list_id]);
    }
    const updated = (await client.query<ImportRow>(`UPDATE template_imports SET undone_at = now(), removed_count = $3, kept_count = $4
      WHERE owner_id = $1 AND id = $2 RETURNING ${IMPORT_COLUMNS}`, [owner, id, removed.rowCount ?? 0, kept])).rows[0]!;
    return { import: importView(updated), removed: removed.rowCount ?? 0, kept };
  });
}

/** A new list named after the pack. An existing open list with that name gets a numbered sibling ("Exam preparation (2)"). */
async function createList(client: Client, owner: string, base: string): Promise<string> {
  const { rows } = await client.query<{ name: string }>('SELECT name FROM task_lists WHERE owner_id = $1 AND archived_at IS NULL', [owner]);
  const taken = new Set(rows.map((row) => row.name.toLowerCase()));
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} (${n})`;
  const created = await client.query<{ id: string }>('INSERT INTO task_lists(owner_id, name, sort_order) VALUES ($1, $2, 0) RETURNING id', [owner, name]);
  return created.rows[0]!.id;
}
