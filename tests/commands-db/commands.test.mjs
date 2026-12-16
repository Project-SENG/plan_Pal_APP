import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { confirmCommand } from '../../apps/api/src/modules/commands/apply.ts';
import { insertDraft } from '../../apps/api/src/modules/commands/store.ts';
let a,b;
const sessionId = randomUUID();
const databaseName = 'planpal_dc022_' + randomUUID().replaceAll('-', '');
let admin, db, app, created;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['localhost','127.0.0.1','[::1]'].includes(url.hostname)) throw new Error('A loopback database is required.');
  admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  created = true;
  url.pathname = '/' + databaseName;
  const migration = spawnSync(process.execPath, ['scripts/db/migrate.mjs'], { env: { ...process.env, DATABASE_URL: url.href }, windowsHide: true });
  expect(migration.status, String(migration.stderr)).toBe(0);
  db = new PostgresDatabase(url.href);
  app = createApp({ database: db, identity: { async verify(ownerId) {
    if (![a,b].includes(ownerId)) throw new Error('Unknown test identity.');
    return { ownerId, sessionId };
  } } });
});
afterAll(async () => {
  await app?.close();
  if (created) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
  await admin?.end();
});

// --- helpers ---------------------------------------------------------------------------------
async function sql(text, params) { return db.transaction(client => client.query(text, params)); }
async function send(owner, method, path, payload) {
  return app.inject({ method, url: '/api/v1' + path, headers: { authorization: 'Bearer ' + owner }, payload });
}
async function request(owner, method, path, status, payload) {
  const response = await send(owner, method, path, payload);
  expect(response.statusCode, method + ' ' + path + ' ' + response.body).toBe(status);
  return response.body ? response.json() : undefined;
}

beforeEach(async () => {
  a = randomUUID();
  b = randomUUID();
  await request(a,'GET','/me',200);
});
const at = time => '2099-01-07T' + time + ':00.000001Z';
const slot = (start,end) => ({start_at:at(start),end_at:at(end)});
const range = {from:at('08:00'),to:at('15:00')};
const available = () => request(a,'POST','/availability',201,slot('08:00','14:00'));
async function task(quadrant = 'Q1', extra = {}) {
  const t = await request(a,'POST','/tasks',201,{title:'Review',duration_minutes:30,...extra});
  if (!quadrant) return t;
  await request(a,'PATCH','/tasks/'+t.id+'/priority',200,{expected_version:t.version,quadrant});
  return {...t,version:t.version+1};
}
async function draft(intent = 'create_task', payload = {title:'Review'}, candidates = [], questions = []) {
  return db.transaction(client => insertDraft(client,a,{intent,payload,candidates,clarification_questions:questions}));
}
const path = d => '/commands/'+d.id;
const edit = (d,patch,status=200,owner=a) => request(owner,'PATCH',path(d),status,{expected_version:d.version,...patch});
const confirm = (d,status=200,key=d.id,owner=a) => request(owner,'POST',path(d)+'/confirm',status,
  {expected_version:d.version,idempotency_key:key});
const target = t => ({task_id:t.id,expected_task_version:t.version});
const schedule = (t,start='09:00',end='09:30',version=2) =>
  ({...target(t),...slot(start,end),expected_schedule_version:version});
const rows = async table => (await sql('SELECT * FROM '+table+' WHERE owner_id=$1 ORDER BY 1',[a])).rows;
const snapshot = () => Promise.all(['tasks','classifications','command_drafts','execution_records',
  'schedule_blocks','plan_proposals','user_profiles'].map(rows));
const expire = d => sql("UPDATE command_drafts SET created_at=now()-interval '11 minutes',expires_at=now()-interval '1 minute' WHERE id=$1",[d.id]);

it('01 creates once, initializes the manual classification path and replays the stored result',async () => {
  const d = await draft();
  const first = await confirm(d);
  expect(first).toMatchObject({kind:'task',value:{title:'Review',classification_status:'manual_required'}});
  expect(await confirm(d)).toEqual(first);
  await confirm(d,404,'different');
  expect(await rows('tasks')).toHaveLength(1);
  expect(await rows('classifications')).toMatchObject([{task_id:first.value.id,state:'manual_required'}]);
  expect(await rows('execution_records')).toMatchObject([{result:first,payload_hash:expect.stringMatching(/^[a-f0-9]{64}$/)}]);
  const manual = await task(null);
  expect(manual.classification_status).toBe(first.value.classification_status);
});

it('02 serializes concurrent retries',async () => {
  const d = await draft();
  const [x,y] = await Promise.all([confirm(d),confirm(d)]);
  expect(x).toEqual(y);
  expect(await rows('tasks')).toHaveLength(1);
  expect(await rows('execution_records')).toHaveLength(1);
});

it('03 rejects a key reused for a different revision or draft before lookup',async () => {
  const d = await draft();
  await confirm(d);
  for (const other of [{...d,version:2},await draft()]) {
    expect((await confirm(other,409,d.id)).error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  }
  expect(await rows('tasks')).toHaveLength(1);
});

it('04 rejects expired, stale and foreign edits and confirmations without writes',async () => {
  const d = await draft();
  const expired = await draft();
  await expire(expired);
  const before = await snapshot();
  for (const [item,status,owner] of [[expired,409,a],[{...d,version:2},409,a],[d,404,b]]) {
    await confirm(item,status,item.id,owner);
    await edit(item,{edited_payload:{title:'Changed'}},status,owner);
  }
  expect(await snapshot()).toEqual(before);
});

it('05 validates intent and fields, preserves expiry, bumps version and rejects consumed edits',async () => {
  const d = await draft();
  for (const edited_payload of [{title:''},{title:'Review',duration_minutes:5},target(await task(null))]) {
    await edit(d,{edited_payload},422);
  }
  const updated = await edit(d,{edited_payload:{title:'New'}});
  expect(updated).toMatchObject({version:2,payload:{title:'New'}});
  expect(Date.parse(updated.expires_at)).toBe(Date.parse(d.expires_at));
  await confirm(d,409);
  expect((await confirm(updated)).value.title).toBe('New');
  await edit(updated,{edited_payload:{title:'Again'}},404);
});

it('06 requires owned candidate selection, completes only the chosen task and reopens it',async () => {
  const x = await task(null), y = await task(null);
  const foreign = await request(b,'POST','/tasks',201,{title:'Review'});
  const d = await draft('complete_task',null,[x,y].map(t=>({task_id:t.id,title:t.title,version:t.version})),
    [{id:'task',question:'Which one?'}]);
  await confirm(d,422);
  await edit(d,{selected_task_id:foreign.id},404);
  await edit(d,{selected_task_id:x.id,edited_payload:target(y)},422);
  const updated = await edit(d,{selected_task_id:y.id});
  expect(updated).toMatchObject({payload:target(y),candidates:[],clarification_questions:[]});
  const done = (await confirm(updated)).value;
  expect(done).toMatchObject({id:y.id,status:'completed'});
  expect((await rows('tasks')).find(t=>t.id===x.id)).toMatchObject({status:'open',version:'1'});
  expect((await confirm(await draft('reopen_task',target(done)))).value.status).toBe('open');
});

it('07 edits via task rules and rolls back stale task confirmation',async () => {
  const t = await task(null);
  const stale = await draft('complete_task',target(t));
  const d = await draft('edit_task',{...target(t),changes:{notes:'Edited'}});
  for (const changes of [{status:'completed'},{goal_id:null},{list_id:t.list_id},{consequence:'Late fee'}]) {
    await edit(d,{edited_payload:{...target(t),changes}},422);
  }
  expect((await confirm(d)).value).toMatchObject({notes:'Edited',version:2});
  const before = await snapshot();
  await confirm(stale,409);
  expect(await snapshot()).toEqual(before);
});

it('08 proposes and replays a plan without applying placements',async () => {
  await available();
  await task();
  const d = await draft('generate_plan',range);
  await edit(d,{edited_payload:{from:range.from}},422);
  const proposal = await confirm(d);
  expect(proposal.kind).toBe('plan');
  expect(proposal.value.placements).toHaveLength(1);
  expect(await confirm(d)).toEqual(proposal);
  expect(await rows('plan_proposals')).toHaveLength(1);
  expect(await rows('schedule_blocks')).toHaveLength(0);
});

it('09 schedules, moves and unschedules with one schedule version bump per write',async () => {
  await available();
  const t = await task(null);
  const block = (await confirm(await draft('schedule',schedule(t)))).value;
  const moved = await confirm(await draft('reschedule',{block_id:block.id,expected_block_version:block.version,
    expected_task_version:t.version,expected_schedule_version:3,...slot('10:00','10:30')}));
  expect(moved).toMatchObject({kind:'block',value:{id:block.id,version:2,start_at:at('10:00')}});
  const d = await draft('unschedule',{block_id:block.id,expected_block_version:2,expected_schedule_version:4});
  expect(await confirm(d)).toEqual({kind:'unscheduled',task_id:t.id});
  expect(await rows('schedule_blocks')).toHaveLength(0);
  expect(await rows('tasks')).toHaveLength(1);
  expect(Number((await rows('user_profiles'))[0].schedule_version)).toBe(5);
});

it.each(['10 overlap','11 outside availability','12 deadline'])('%s matches the manual conflict and rolls back',async label => {
  await available();
  const late = label.startsWith('12');
  const t = await task(null,late ? {due_at:at('09:15')} : {});
  const payload = schedule(t);
  if (label.startsWith('10')) {
    await request(a,'POST','/schedule',201,schedule(await task(null)));
    payload.expected_schedule_version++;
  }
  if (label.startsWith('11')) Object.assign(payload,slot('15:00','15:30'));
  const manual = await request(a,'POST','/schedule',409,payload);
  const d = await draft('schedule',payload,[],late ? [{id:'late',question:'After deadline?'}] : []);
  const before = await snapshot();
  const result = await confirm(d,409);
  expect(result.error).toMatchObject({code:manual.error.code,message:manual.error.message});
  expect(await snapshot()).toEqual(before);
  if (late) {
    const acknowledged = await edit(d,{edited_payload:{...payload,late_acknowledged:true}});
    expect((await confirm(acknowledged)).kind).toBe('block');
  }
});

it('13 rejects a foreign target even when embedded in a draft',async () => {
  const t = await request(b,'POST','/tasks',201,{title:'Private'});
  const d = await draft('complete_task',target(t));
  await edit(d,{edited_payload:target(t)},404);
  await confirm(d,404);
  expect((await request(b,'GET','/tasks/'+t.id,200)).task.status).toBe('open');
  expect(await rows('execution_records')).toHaveLength(0);
});

it('14 consumes the draft once even when concurrent keys differ',async () => {
  const d = await draft();
  const results = await Promise.all(['one','two'].map(idempotency_key =>
    send(a,'POST',path(d)+'/confirm',{expected_version:1,idempotency_key})));
  expect(results.map(r=>r.statusCode).sort()).toEqual([200,404]);
  expect(await rows('tasks')).toHaveLength(1);
  expect(await rows('execution_records')).toHaveLength(1);
});

it('15 rolls back execution when recording the result fails',async () => {
  const d = await draft();
  await sql("ALTER TABLE execution_records ADD CONSTRAINT reject_test_key CHECK (idempotency_key <> 'fail-record')");
  try {
    const before = await snapshot();
    await confirm(d,422,'fail-record');
    expect(await snapshot()).toEqual(before);
  } finally {
    await sql('ALTER TABLE execution_records DROP CONSTRAINT reject_test_key');
  }
  expect((await confirm(d,200,'fail-record')).kind).toBe('task');
});

it('16 serializes confirmation and editing of the same revision',async () => {
  const d = await draft();
  const [confirmed,edited] = await Promise.all([
    send(a,'POST',path(d)+'/confirm',{expected_version:d.version,idempotency_key:d.id}),
    send(a,'PATCH',path(d),{expected_version:d.version,edited_payload:{title:'Changed'}}),
  ]);
  const [tasks,classifications,drafts,records] = await snapshot();
  if (confirmed.statusCode === 200) {
    expect(edited.statusCode).toBe(404);
    const result = confirmed.json();
    expect(tasks).toMatchObject([{id:result.value.id,title:'Review'}]);
    expect(classifications).toMatchObject([{task_id:result.value.id,state:'manual_required'}]);
    expect(records).toMatchObject([{idempotency_key:d.id,result}]);
    expect(drafts).toEqual([]);
  } else {
    expect(edited.statusCode).toBe(200);
    expect(confirmed.statusCode).toBe(409);
    expect(confirmed.json().error.code).toBe('VERSION_CONFLICT');
    expect(drafts).toMatchObject([{id:d.id,version:'2',payload:{title:'Changed'}}]);
    expect([tasks,classifications,records]).toEqual([[],[],[]]);
  }
});

it('17 rejects a foreign draft inside the confirmation transaction without HTTP identity checks',async () => {
  await request(b,'GET','/me',200);
  const d = await draft();
  const before = await snapshot();
  await expect(db.transaction(client => confirmCommand(client,b,d.id,{
    expected_version:d.version,idempotency_key:d.id,
  }))).rejects.toMatchObject({status:404,code:'NOT_FOUND'});
  expect(await snapshot()).toEqual(before);
  for (const table of ['tasks','classifications','execution_records']) {
    expect((await sql('SELECT 1 FROM '+table+' WHERE owner_id=$1',[b])).rows).toEqual([]);
  }
});
