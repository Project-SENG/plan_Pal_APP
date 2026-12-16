import type { FastifyInstance } from 'fastify';
import type { DatabaseDependency } from '../../database.js';
import { advanceSchedule, intervalFields, rangeContext } from './availability.js';
import { checkVersion, DomainError, lockProfile, missing, route, type Client } from './http.js';

type Versions = { expected_version: number; expected_schedule_version: number };
type Placement = { start_at: string; end_at: string; expected_task_version: number; late_acknowledged?: boolean };
type Create = Placement & { task_id: string; expected_schedule_version: number };
type Patch = Versions & Partial<Placement> & { expected_task_version: number; locked?: boolean };
export const blockFields = `${intervalFields},task_id,source,locked`;
const conflict = (message: string) => new DomainError(409,'TIME_CONFLICT',message);

// The caller holds the profile and task locks. Use PostgreSQL instants throughout,
// including deadline comparisons and resizing, to retain microsecond precision.
export async function validatePlacement(client: Client, owner: string, taskId: string,
  start: string, end: string | null, acknowledged = false) {
  const { rows } = await client.query(`
    WITH candidate AS (
      SELECT $3::timestamptz AS starts, $3::timestamptz + duration_minutes * interval '1 minute' AS ends, due_at
      FROM tasks WHERE owner_id=$1 AND id=$2
    )
    SELECT ends IS NOT NULL AND ($4::timestamptz IS NULL OR ends=$4) AS matches,
      ends > due_at AS late,
      EXISTS (SELECT 1 FROM availability WHERE owner_id=$1 AND start_at<=starts AND end_at>=ends) AS fits,
      EXISTS (SELECT 1 FROM schedule_blocks WHERE owner_id=$1 AND task_id<>$2
        AND tstzrange(start_at,end_at,'[)') && tstzrange(starts,ends,'[)')) AS overlaps
    FROM candidate`,[owner,taskId,start,end]);
  const result = rows[0];
  if (!result.matches) throw conflict('Set a task duration matching the block.');
  if (!result.fits) throw conflict('The block must fit inside one availability window.');
  if (result.overlaps) throw conflict('The block overlaps another task.');
  if (result.late && !acknowledged) throw conflict('Acknowledge scheduling after the deadline.');
}

async function lockTask(client: Client, owner: string, id: string, expected: number) {
  const { rows } = await client.query('SELECT version FROM tasks WHERE owner_id=$1 AND id=$2 FOR UPDATE',[owner,id]);
  if (!rows[0]) throw missing();
  checkVersion(rows[0].version,expected);
}

export async function createBlock(client: Client, owner: string, data: Create) {
  const profile = await lockProfile(client,owner);
  await lockTask(client,owner,data.task_id,data.expected_task_version);
  checkVersion(profile.schedule_version,data.expected_schedule_version);
  await validatePlacement(client,owner,data.task_id,data.start_at,data.end_at,data.late_acknowledged);
  const { rows } = await client.query(`
    INSERT INTO schedule_blocks(owner_id,task_id,start_at,end_at,source,locked)
    VALUES ($1,$2,$3,$4,'manual',true) ON CONFLICT (task_id) DO NOTHING
    RETURNING ${blockFields}`,[owner,data.task_id,data.start_at,data.end_at]);
  if (!rows[0]) throw conflict('The task already has a block.');
  await advanceSchedule(client,owner);
  return rows[0];
}

async function existingBlock(client: Client, owner: string, id: string, data: Versions) {
  const profile = await lockProfile(client,owner);
  const { rows } = await client.query('SELECT task_id,version FROM schedule_blocks WHERE owner_id=$1 AND id=$2',[owner,id]);
  if (!rows[0]) throw missing();
  checkVersion(rows[0].version,data.expected_version);
  checkVersion(profile.schedule_version,data.expected_schedule_version);
  return rows[0].task_id as string;
}

export async function patchBlock(client: Client, owner: string, id: string, data: Patch) {
  const taskId = await existingBlock(client,owner,id,data);
  await lockTask(client,owner,taskId,data.expected_task_version);
  if (data.start_at && data.end_at) {
    await validatePlacement(client,owner,taskId,data.start_at,data.end_at,data.late_acknowledged);
  }
  const { rows } = await client.query(`
    UPDATE schedule_blocks SET start_at=COALESCE($3,start_at),end_at=COALESCE($4,end_at),
      locked=COALESCE($5,locked),source=CASE WHEN $3::timestamptz IS NULL THEN source ELSE 'manual' END,version=version+1
    WHERE owner_id=$1 AND id=$2 RETURNING ${blockFields}`,[owner,id,data.start_at,data.end_at,data.locked]);
  await advanceSchedule(client,owner);
  return rows[0];
}

export async function deleteBlock(client: Client, owner: string, id: string, data: Versions) {
  const taskId = await existingBlock(client,owner,id,data);
  await client.query('DELETE FROM schedule_blocks WHERE owner_id=$1 AND id=$2',[owner,id]);
  await advanceSchedule(client,owner);
  return taskId;
}

// Called after the task update but before classification refresh in the same transaction.
export async function resizeBlock(client: Client, owner: string, taskId: string) {
  // TaskPatch has no acknowledgment field. A block that already ended after the
  // deadline was acknowledged when it was placed; resizing it without moving its
  // end later (for example shortening it) needs no new acknowledgment.
  const { rows } = await client.query(`
    SELECT b.start_at::text AS start_at, b.end_at > t.due_at
        AND b.start_at + t.duration_minutes * interval '1 minute' <= b.end_at AS acknowledged
    FROM schedule_blocks b JOIN tasks t ON t.owner_id=b.owner_id AND t.id=b.task_id
    WHERE b.owner_id=$1 AND b.task_id=$2`,[owner,taskId]);
  if (!rows[0]) return;
  await validatePlacement(client,owner,taskId,rows[0].start_at,null,rows[0].acknowledged === true);
  await client.query(`
    UPDATE schedule_blocks b SET end_at=b.start_at+t.duration_minutes * interval '1 minute',version=b.version+1
    FROM tasks t WHERE t.owner_id=$1 AND t.id=$2 AND b.owner_id=t.owner_id AND b.task_id=t.id`,[owner,taskId]);
  await advanceSchedule(client,owner);
}

export function registerSchedule(app: FastifyInstance, db: DatabaseDependency) {
  route(app,db,'GET','/schedule','getSchedule',200,async (client,owner,req) => {
    const { from,to } = req.query as { from: string; to: string };
    const { rows } = await client.query(`
      SELECT COALESCE((SELECT schedule_version FROM user_profiles WHERE owner_id=$1),1)::float8 AS schedule_version,
        ARRAY(SELECT row_to_json(b) FROM (
          SELECT ${blockFields} FROM schedule_blocks WHERE owner_id=$1
            AND tstzrange(start_at,end_at,'[)') && tstzrange($2,$3,'[)') ORDER BY start_at,id
        ) b) AS items`,[owner,from,to]);
    return rows[0];
  },rangeContext);
  route(app,db,'POST','/schedule','createBlock',201,(client,owner,req) =>
    createBlock(client,owner,req.body as Create));
  route(app,db,'PATCH','/schedule/:id','patchBlock',200,(client,owner,req) =>
    patchBlock(client,owner,(req.params as { id: string }).id,req.body as Patch));
  route(app,db,'DELETE','/schedule/:id','deleteBlock',204,async (client,owner,req) => {
    await deleteBlock(client,owner,(req.params as { id: string }).id,req.query as Versions);
  });
}
