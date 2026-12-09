import type { FastifyInstance } from 'fastify';
import type { DatabaseDependency } from '../../database.js';
import { checkVersion, invalid, lockProfile, missing, route, stale, type Client } from './http.js';
import { saveClassification } from './classifications.js';
import type { Classification } from '../classification/policy-service.js';

type Fields = Record<string, unknown>;
const taskFields = ['title','notes','duration_minutes','due_at','goal_id','consequence','list_id','status'];
const listFields = ['name','sort_order','archived_at'];
const taskSelect = "SELECT t.*, COALESCE(c.state,'manual_required') AS classification_status FROM tasks t LEFT JOIN classifications c ON c.owner_id=t.owner_id AND c.task_id=t.id";

async function row(client: Client, table: 'tasks' | 'task_lists', owner: string, id: string) {
  const result = await client.query(`SELECT *, version::text AS version FROM ${table} WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner,id]);
  if (!result.rows[0]) throw missing();
  return result.rows[0];
}

async function task(client: Client, owner: string, id: string) {
  const { rows } = await client.query(`SELECT to_jsonb(item) AS value FROM (${taskSelect} WHERE t.owner_id=$1 AND t.id=$2) item`, [owner,id]);
  if (!rows[0]) throw missing();
  return rows[0].value;
}

async function taskReferences(client: Client, owner: string, data: Fields) {
  if (data.list_id && (await row(client,'task_lists',owner,String(data.list_id))).archived_at) throw invalid();
  if (data.goal_id && !(await client.query('SELECT 1 FROM profile_goals WHERE owner_id=$1 AND id=$2', [owner,data.goal_id])).rowCount) throw missing();
}

export async function createTask(client: Client, owner: string, data: Fields) {
  const profile = await lockProfile(client,owner);
  await taskReferences(client,owner,data);
  const { rows } = await client.query(`
    INSERT INTO tasks(owner_id,title,notes,duration_minutes,due_at,goal_id,consequence,list_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
  [owner,data.title,data.notes ?? '',data.duration_minutes,data.due_at,data.goal_id,data.consequence,data.list_id]);
  const id = rows[0].id;
  await client.query('INSERT INTO classifications(task_id,owner_id,context_version) VALUES ($1,$2,$3)', [id,owner,profile.context_version]);
  return task(client,owner,id);
}

function updateFields(data: Fields, allowed: string[]) {
  const keys = allowed.filter(key => Object.hasOwn(data,key));
  return { values: keys.map(key => data[key]), assignments: keys.map((key,index) => `${key}=$${index+3}`) };
}

export async function patchTask(client: Client, owner: string, id: string, data: Fields) {
  await lockProfile(client,owner);
  const before = await row(client,'tasks',owner,id);
  checkVersion(before.version, Number(data.expected_version));
  await taskReferences(client,owner,data);
  const { values, assignments } = updateFields(data,taskFields);
  if (data.status === 'completed' && before.status !== 'completed') assignments.push('completed_at=now()');
  if (data.status === 'open') assignments.push('completed_at=NULL');
  await client.query(`UPDATE tasks SET ${assignments.join(',')},version=version+1,updated_at=now() WHERE owner_id=$1 AND id=$2`, [owner,id,...values]);
  if (['title','notes','due_at','goal_id','consequence','duration_minutes'].some(field => Object.hasOwn(data,field))) {
    await client.query("UPDATE classifications SET stale=true WHERE owner_id=$1 AND task_id=$2 AND state='classified'", [owner,id]);
  }
  return task(client,owner,id);
}

export type PriorityPatch = {
  expected_version: number;
  quadrant?: 'Q1' | 'Q2' | 'Q3' | 'Q4';
  important?: boolean;
  urgent?: boolean;
  important_lock?: boolean;
  urgent_lock?: boolean;
};

export function priorityDimensions(patch: PriorityPatch): { important: boolean; urgent: boolean } {
  if (patch.quadrant === 'Q1') return { important: true, urgent: true };
  if (patch.quadrant === 'Q2') return { important: true, urgent: false };
  if (patch.quadrant === 'Q3') return { important: false, urgent: true };
  if (patch.quadrant === 'Q4') return { important: false, urgent: false };
  if (typeof patch.important !== 'boolean' || typeof patch.urgent !== 'boolean') {
    throw invalid();
  }
  return { important: patch.important, urgent: patch.urgent };
}

async function readClassification(client: Client, owner: string, id: string) {
  const { rows } = await client.query<{
    important: boolean | null;
    urgent: boolean | null;
    quadrant: 'Q1' | 'Q2' | 'Q3' | 'Q4' | null;
    state: Classification['state'];
    source: Classification['source'];
    explanation: string;
    reason_codes: string[];
    evidence_refs: string[];
    evidence: Classification['evidence'];
    policy_version: string | null;
    model_id: string | null;
    classified_at: string | null;
    important_lock: boolean;
    urgent_lock: boolean;
  }>(`
    SELECT important, urgent, quadrant, state, source, explanation, reason_codes, evidence_refs, evidence,
      policy_version, model_id, classified_at, important_lock, urgent_lock
    FROM classifications WHERE owner_id=$1 AND task_id=$2 FOR UPDATE`,
  [owner, id]);
  return rows[0] ?? null;
}

export async function patchPriority(client: Client, owner: string, id: string, data: PriorityPatch) {
  const profile = await lockProfile(client, owner);
  const beforeTask = await row(client, 'tasks', owner, id);
  checkVersion(beforeTask.version, data.expected_version);

  await client.query(
    'UPDATE tasks SET version=version+1,updated_at=now() WHERE owner_id=$1 AND id=$2',
    [owner, id],
  );
  const previous = await readClassification(client, owner, id);
  const hasDimensionPatch = Object.hasOwn(data, 'quadrant') ||
    Object.hasOwn(data, 'important') || Object.hasOwn(data, 'urgent');

  let important: boolean | null = previous?.important ?? null;
  let urgent: boolean | null = previous?.urgent ?? null;
  if (hasDimensionPatch) {
    if (Object.hasOwn(data, 'quadrant')) {
      const dimensions = priorityDimensions(data);
      important = dimensions.important;
      urgent = dimensions.urgent;
    } else {
      if (Object.hasOwn(data, 'important')) important = data.important ?? null;
      if (Object.hasOwn(data, 'urgent')) urgent = data.urgent ?? null;
    }
  }

  const importantLock = Object.hasOwn(data, 'important_lock')
    ? Boolean(data.important_lock)
    : Object.hasOwn(data, 'quadrant') || Object.hasOwn(data, 'important') ? true : previous?.important_lock ?? false;
  const urgentLock = Object.hasOwn(data, 'urgent_lock')
    ? Boolean(data.urgent_lock)
    : Object.hasOwn(data, 'quadrant') || Object.hasOwn(data, 'urgent') ? true : previous?.urgent_lock ?? false;

  const quadrant = important === null || urgent === null ? null
    : important && urgent ? 'Q1'
      : important && !urgent ? 'Q2'
        : !important && urgent ? 'Q3' : 'Q4';
  const classified = quadrant !== null;
  const unclassified = !classified;
  const preservePrevious = unclassified && previous?.state !== 'manual_required' && previous !== null;
  const classification: Classification = {
    task_id: id,
    important,
    urgent,
    quadrant,
    state: classified ? 'classified' : preservePrevious ? previous.state : 'manual_required',
    source: classified ? 'manual' : preservePrevious ? previous.source : null,
    explanation: preservePrevious ? previous.explanation : '',
    reason_codes: preservePrevious ? previous.reason_codes : [],
    evidence_refs: preservePrevious ? previous.evidence_refs : [],
    evidence: preservePrevious ? previous.evidence : null,
    policy_version: preservePrevious ? previous.policy_version : null,
    context_version: Number(profile.context_version),
    model_id: preservePrevious ? previous.model_id : null,
    classified_at: classified ? new Date().toISOString().replace('.000Z', 'Z') : preservePrevious ? previous.classified_at : null,
    important_lock: importantLock,
    urgent_lock: urgentLock,
    stale: false,
  };

  const saved = await saveClassification(client, owner, classification, Number(beforeTask.version) + 1, null, true);
  if (saved === 'stale') throw stale();

  const { rows } = await client.query<{ classification: unknown }>(`
    SELECT to_jsonb(c)-'owner_id' AS classification
    FROM classifications c WHERE owner_id=$1 AND task_id=$2`, [owner, id]);
  if (!rows[0]) throw missing();
  return rows[0].classification;
}

function cursor(value: unknown): [string | null, string | null] {
  if (!value) return [null,null];
  try {
    const decoded = JSON.parse(Buffer.from(String(value),'base64url').toString('utf8'));
    if (Array.isArray(decoded) && decoded.length === 2 &&
        typeof decoded[0] === 'string' && Number.isFinite(Date.parse(decoded[0])) &&
        typeof decoded[1] === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(decoded[1])) return [decoded[0],decoded[1]];
  } catch { throw invalid(); }
  throw invalid();
}

export function registerTasks(app: FastifyInstance, db: DatabaseDependency) {
  route(app,db,'POST','/tasks','createTask',201,(client,owner,req) => createTask(client,owner,req.body as Fields));
  route(app,db,'GET','/tasks','listTasks',200,async (client,owner,req) => {
    const q = req.query as Fields;
    const limit = Number(q.limit ?? 25);
    const [time,id] = cursor(q.cursor);
    const { rows } = await client.query(`
      SELECT to_jsonb(item) AS value, item.created_at::text AS cursor_time FROM (
        ${taskSelect} WHERE t.owner_id=$1 AND ($2::text IS NULL OR t.status=$2)
        AND ($3::text IS NULL OR strpos(lower(t.title || ' ' || t.notes),lower($3))>0)
        AND ($4::uuid IS NULL OR t.list_id=$4) AND ($5::text IS NULL OR c.quadrant=$5)
        AND ($6::timestamptz IS NULL OR (t.created_at,t.id)>($6,$7::uuid))
        ORDER BY t.created_at,t.id LIMIT $8
      ) item ORDER BY item.created_at,item.id`, [owner,q.status,q.q,q.list_id,q.quadrant,time,id,limit+1]);
    const page = rows.slice(0,limit);
    const last = page.at(-1);
    return { items: page.map(item => item.value),
      nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.cursor_time,last.value.id])).toString('base64url') : null };
  });
  route(app,db,'GET','/tasks/:id','getTask',200,async (client,owner,req) => {
    const { id } = req.params as { id: string };
    const profile = await lockProfile(client, owner);
    await row(client,'tasks',owner,id);
    // Older imports can predate the classification row. Initialize the manual state without enqueueing work.
    await client.query(
      'INSERT INTO classifications(task_id,owner_id,context_version) VALUES ($1,$2,$3) ON CONFLICT (task_id) DO NOTHING',
      [id, owner, profile.context_version],
    );
    const { rows } = await client.query(`
      SELECT to_jsonb(c)-'owner_id' AS classification,
        (SELECT to_jsonb(b) FROM schedule_blocks b WHERE b.owner_id=$1 AND b.task_id=$2) AS block
      FROM classifications c WHERE owner_id=$1 AND task_id=$2`, [owner,id]);
    return { task: await task(client,owner,id), ...rows[0] };
  });
  route(app,db,'PATCH','/tasks/:id','patchTask',200,(client,owner,req) =>
    patchTask(client,owner,(req.params as { id:string }).id,req.body as Fields));
  route(app,db,'PATCH','/tasks/:id/priority','patchPriority',200,(client,owner,req) =>
    patchPriority(client,owner,(req.params as { id:string }).id,req.body as PriorityPatch));
  route(app,db,'DELETE','/tasks/:id','deleteTask',204,async (client,owner,req) => {
    const { id } = req.params as { id:string };
    await lockProfile(client,owner);
    checkVersion((await row(client,'tasks',owner,id)).version,Number((req.query as Fields).expected_version));
    await client.query('DELETE FROM tasks WHERE owner_id=$1 AND id=$2',[owner,id]);
  });
  route(app,db,'GET','/lists','listLists',200,async (client,owner) => {
    await lockProfile(client,owner);
    const { rows } = await client.query('SELECT to_jsonb(l) AS value FROM task_lists l WHERE owner_id=$1 ORDER BY is_inbox DESC,sort_order,id',[owner]);
    return { items: rows.map(item => item.value) };
  });
  route(app,db,'POST','/lists','createList',201,async (client,owner,req) => {
    await lockProfile(client,owner);
    const data = req.body as Fields;
    const { rows } = await client.query('INSERT INTO task_lists AS l(owner_id,name,sort_order) VALUES ($1,$2,$3) RETURNING to_jsonb(l) AS value',[owner,data.name,data.sort_order ?? 0]);
    return rows[0].value;
  });
  route(app,db,'PATCH','/lists/:id','patchList',200,async (client,owner,req) => {
    await lockProfile(client,owner);
    const { id } = req.params as { id:string };
    const data = req.body as Fields;
    const before = await row(client,'task_lists',owner,id);
    checkVersion(before.version,Number(data.expected_version));
    if (before.is_inbox && data.archived_at) throw invalid();
    const { values, assignments } = updateFields(data,listFields);
    const { rows } = await client.query(`UPDATE task_lists l SET ${assignments.join(',')},version=version+1 WHERE owner_id=$1 AND id=$2 RETURNING to_jsonb(l) AS value`,[owner,id,...values]);
    return rows[0].value;
  });
  route(app,db,'DELETE','/lists/:id','deleteList',204,async (client,owner,req) => {
    await lockProfile(client,owner);
    const { id } = req.params as { id:string };
    const data = req.query as Fields;
    const before = await row(client,'task_lists',owner,id);
    checkVersion(before.version,Number(data.expected_version));
    if (before.is_inbox || String(data.target_list_id).toLowerCase() === id.toLowerCase()) throw invalid();
    if (data.target_list_id) {
      const target = await row(client,'task_lists',owner,String(data.target_list_id));
      checkVersion(target.version,Number(data.expected_target_version));
      if (target.archived_at) throw invalid();
      await client.query('UPDATE tasks SET list_id=$3,version=version+1,updated_at=now() WHERE owner_id=$1 AND list_id=$2',[owner,id,data.target_list_id]);
    }
    if ((await client.query('SELECT 1 FROM tasks WHERE owner_id=$1 AND list_id=$2 LIMIT 1',[owner,id])).rowCount) throw invalid();
    await client.query('DELETE FROM task_lists WHERE owner_id=$1 AND id=$2',[owner,id]);
  });
}
