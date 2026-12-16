import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { DatabaseDependency } from '../../database.js';
import { checkVersion, DomainError, invalid, missing, normalizeDates, route, validator, type Client } from '../domain/http.js';
import { profileForPlan, utc } from '../domain/plan-inputs.js';
import { createProposal } from '../domain/plans.js';
import { createBlock, deleteBlock, patchBlock } from '../domain/schedule.js';
import { createTask, patchTask } from '../domain/tasks.js';
import type { StoredDraft } from './store.js';

type Payload = Record<string, unknown>;
type Edit = { expected_version: number; edited_payload?: Payload; selected_task_id?: string };
type Confirm = { expected_version: number; idempotency_key: string };
const schemas = {
  create_task: 'TaskCreate', edit_task: 'EditTaskAction', complete_task: 'TargetTask', reopen_task: 'TargetTask',
  schedule: 'ScheduleCreate', reschedule: 'RescheduleAction', unschedule: 'UnscheduleAction', generate_plan: 'PlanCreate',
};

const fields = `id,owner_id,version::float8 AS version,intent,payload,candidates,clarification_questions,
  ${utc('expires_at')} AS expires_at`;

async function load(client: Client, owner: string, id: string, version: number) {
  const draft = (await client.query<StoredDraft & { expired: boolean }>(`
    SELECT ${fields},expires_at <= clock_timestamp() AS expired
    FROM command_drafts WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner,id])).rows[0];
  if (!draft) throw missing();
  checkVersion(String(draft.version),version);
  if (draft.expired) throw new DomainError(409,'VERSION_CONFLICT','Command expired. Interpret it again.');
  return draft;
}

function validate(draft: StoredDraft, payload: Payload | null, timezone: string): asserts payload is Payload {
  if (!draft.intent || !payload || !validator.validate(schemas[draft.intent],payload,{ timezone }).valid) throw invalid();
  // Section 6 reserves status changes for complete/reopen.
  if (draft.intent === 'edit_task' && Object.keys(payload.changes as Payload)
    .some(key => !['title','notes','duration_minutes','due_at'].includes(key))) throw invalid();
}

async function edit(client: Client, owner: string, id: string, data: Edit) {
  const profile = await profileForPlan(client,owner);
  const draft = await load(client,owner,id,data.expected_version);
  const selected = data.selected_task_id?.toLowerCase();
  let payload = data.edited_payload ?? draft.payload;
  if (selected && !data.edited_payload) {
    // Selection cannot answer an unrelated ambiguity or invent missing edits/times.
    if (draft.clarification_questions.some(q => q.id !== 'task')) throw invalid();
    const task = (await client.query(`
      SELECT t.version,b.id AS block_id,b.version AS block_version FROM tasks t
      LEFT JOIN schedule_blocks b ON b.owner_id=t.owner_id AND b.task_id=t.id
      WHERE t.owner_id=$1 AND t.id=$2 FOR UPDATE OF t`,[owner,selected])).rows[0];
    if (!task) throw missing();
    if (draft.intent === 'unschedule' || draft.intent === 'reschedule') {
      if (!task.block_id) throw missing();
      payload = { ...payload, block_id:task.block_id, expected_block_version:Number(task.block_version),
        expected_schedule_version:Number(profile.schedule_version),
        ...(draft.intent === 'reschedule' && { expected_task_version:Number(task.version) }) };
    } else {
      payload = { ...payload, task_id:selected, expected_task_version:Number(task.version) };
    }
  }
  validate(draft,payload,profile.timezone);
  if (payload.task_id || payload.block_id) {
    const task = (await client.query(`
      SELECT t.id,t.version FROM tasks t
      LEFT JOIN schedule_blocks b ON b.owner_id=t.owner_id AND b.task_id=t.id
      WHERE t.owner_id=$1 AND (t.id=$2 OR b.id=$3) FOR UPDATE OF t`,
    [owner,payload.task_id,payload.block_id])).rows[0];
    if (!task) throw missing();
    if (selected && selected !== task.id) throw invalid();
    if (draft.candidates.length) {
      const candidate = draft.candidates.find(c => c.task_id === task.id);
      if (!candidate) throw invalid();
      checkVersion(task.version,candidate.version);
    }
  } else if (selected) throw invalid();
  return (await client.query(`
    UPDATE command_drafts SET version=version+1,payload=$3,candidates='[]',clarification_questions='[]'
    WHERE owner_id=$1 AND id=$2 RETURNING ${fields}`,[owner,id,payload])).rows[0];
}

async function execute(client: Client, owner: string, draft: StoredDraft, timezone: string) {
  const p = draft.payload;
  validate(draft,p,timezone);
  // Late placements go through the same acknowledgement check as manual writes.
  if (draft.clarification_questions.some(q => q.id !== 'late' ||
    (draft.intent !== 'schedule' && draft.intent !== 'reschedule'))) throw invalid();
  switch (draft.intent) {
    case 'create_task':
      return { kind:'task', value:await createTask(client,owner,p) };
    case 'edit_task':
    case 'complete_task':
    case 'reopen_task': {
      const changes = draft.intent === 'edit_task' ? p.changes as Payload :
        { status:draft.intent === 'complete_task' ? 'completed' : 'open' };
      return { kind:'task', value:await patchTask(client,owner,String(p.task_id),
        { ...changes, expected_version:p.expected_task_version }) };
    }
    case 'schedule':
      return { kind:'block', value:await createBlock(client,owner,p as Parameters<typeof createBlock>[2]) };
    case 'reschedule':
      return { kind:'block', value:await patchBlock(client,owner,String(p.block_id),{
        ...p, expected_version:Number(p.expected_block_version), expected_task_version:Number(p.expected_task_version),
        expected_schedule_version:Number(p.expected_schedule_version),
      }) };
    case 'unschedule': {
      const taskId = await deleteBlock(client,owner,String(p.block_id),{
        expected_version:Number(p.expected_block_version), expected_schedule_version:Number(p.expected_schedule_version),
      });
      return { kind:'unscheduled', task_id:taskId };
    }
    case 'generate_plan':
      return { kind:'plan', value:await createProposal(client,owner,p) };
    default: throw invalid();
  }
}

export async function confirmCommand(client: Client, owner: string, id: string, data: Confirm) {
  const profile = await profileForPlan(client,owner);
  // A draft revision is immutable. Replay must work even after consuming it.
  // Replay must work before lookup, even after the draft has been deleted.
  // Every update to command_drafts must bump version so (id, version) identifies
  // one immutable action payload, including the selected task.
  const hash = createHash('sha256').update(JSON.stringify(['confirmCommand',id.toLowerCase(),data.expected_version])).digest('hex');
  const prior = (await client.query(
    'SELECT payload_hash,result FROM execution_records WHERE owner_id=$1 AND idempotency_key=$2',
    [owner,data.idempotency_key])).rows[0];
  if (prior) {
    if (prior.payload_hash !== hash) throw new DomainError(409,'IDEMPOTENCY_KEY_REUSED','Use a new key for a different request.');
    return prior.result;
  }
  const draft = await load(client,owner,id,data.expected_version);
  const result = normalizeDates(await execute(client,owner,draft,profile.timezone));
  await client.query('INSERT INTO execution_records(owner_id,idempotency_key,payload_hash,result) VALUES ($1,$2,$3,$4)',
    [owner,data.idempotency_key,hash,result]);
  await client.query('DELETE FROM command_drafts WHERE owner_id=$1 AND id=$2',[owner,id]);
  return result;
}

export function registerCommandExecution(app: FastifyInstance, db: DatabaseDependency) {
  route(app,db,'PATCH','/commands/:id','patchCommand',200,(client,owner,req) =>
    edit(client,owner,(req.params as { id:string }).id,req.body as Edit));
  route(app,db,'POST','/commands/:id/confirm','confirmCommand',200,(client,owner,req) =>
    confirmCommand(client,owner,(req.params as { id:string }).id,req.body as Confirm));
}
