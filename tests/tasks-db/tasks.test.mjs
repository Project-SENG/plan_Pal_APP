import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { PostgresDatabase } from '../../apps/api/src/database.ts';

const a = randomUUID(), b = randomUUID(), sessionId = randomUUID();
const databaseName = 'planpal_domain_' + randomUUID().replaceAll('-', '');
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
  expect(migration.status).toBe(0);
  db = new PostgresDatabase(url.href);
  app = createApp({ database: db, identity: { async verify(ownerId) {
    if (![a,b].includes(ownerId)) throw new Error('Unknown test identity.');
    return { ownerId, sessionId };
  } } });
});
afterAll(async () => {
  await app?.close();
  if (created) await admin.query(`DROP DATABASE "${databaseName}"`);
  await admin?.end();
});
async function request(owner, method, path, status, payload) {
  const response = await app.inject({ method, url: '/api/v1' + path, headers: { authorization: 'Bearer ' + owner }, payload });
  expect(response.statusCode, method + ' ' + path + ' ' + response.body).toBe(status);
  return response.body ? response.json() : undefined;
}

it('runs real task CRUD with isolation, stable paging and no paid job', async () => {
  await request(a,'POST','/tasks',422,{title:'  '});
  const task = await request(a,'POST','/tasks',201,{title:'Isolation test'});
  expect(task.classification_status).toBe('manual_required');
  const path = '/tasks/' + task.id;
  await request(b,'GET',path,404);
  await request(b,'PATCH',path,404,{expected_version:task.version,title:'Foreign change'});
  await request(b,'DELETE',path+'?expected_version=1',404);
  const detail = await request(a,'GET',path,200);
  expect(detail.task).toEqual(task);
  const done = await request(a,'PATCH',path,200,{expected_version:task.version,status:'completed'});
  expect(done.completed_at).toBeTruthy();
  await request(a,'PATCH',path,409,{expected_version:task.version,status:'open'});
  const reopened = await request(a,'PATCH',path,200,{expected_version:done.version,status:'open'});
  expect(reopened.completed_at).toBeNull();
  await request(a,'POST','/tasks',201,{title:'Isolation test two'});
  const page = await request(a,'GET','/tasks?status=open&q=isolation&limit=1',200);
  const next = await request(a,'GET','/tasks?status=open&q=isolation&limit=1&cursor='+page.nextCursor,200);
  expect(next.items[0].id).not.toBe(page.items[0].id);
  expect(next.nextCursor).toBeNull();
  expect((await request(b,'GET','/tasks?q=isolation',200)).items).toEqual([]);
  await request(a,'DELETE',path+'?expected_version='+reopened.version,204);
  await request(a,'GET',path,404);
  expect(await db.transaction(async client => (await client.query('SELECT 1 FROM jobs WHERE owner_id=$1',[a])).rowCount)).toBe(0);
});

it('atomically reassigns an owned list and preserves Inbox', async () => {
  const inbox = (await request(a,'GET','/lists',200)).items.find(item => item.is_inbox);
  const list = await request(a,'POST','/lists',201,{name:'Project'});
  const moved = await request(a,'POST','/tasks',201,{title:'Move me',list_id:list.id});
  await request(b,'POST','/tasks',404,{title:'Foreign list',list_id:list.id});
  await request(a,'DELETE','/lists/'+inbox.id+'?expected_version='+inbox.version,422);
  await request(a,'DELETE','/lists/'+list.id+'?expected_version='+list.version,422);
  await request(a,'DELETE','/lists/'+list.id+'?expected_version='+list.version+'&target_list_id='+inbox.id+'&expected_target_version='+inbox.version,204);
  const detail = await request(a,'GET','/tasks/'+moved.id,200);
  expect(detail.task.list_id).toBe(inbox.id);
  expect(detail.task.version).toBe(moved.version+1);
});

it('rejects version-only edits, null task lists, and invalid page sizes', async () => {
  const list = await request(a,'POST','/lists',201,{name:'Validation list'});
  const task = await request(a,'POST','/tasks',201,{title:'Validation task',list_id:list.id});
  await request(a,'PATCH','/lists/'+list.id,422,{expected_version:list.version});
  await request(a,'PATCH','/tasks/'+task.id,422,{expected_version:task.version});
  await request(a,'PATCH','/tasks/'+task.id,422,{expected_version:task.version,list_id:null});
  await request(a,'POST','/tasks',422,{title:'Null list',list_id:null});
  expect((await request(a,'GET','/tasks/'+task.id,200)).task).toEqual(task);
  expect((await request(a,'GET','/lists',200)).items).toContainEqual(list);
  for (const limit of ['-1','0','1.5','51']) {
    await request(a,'GET','/tasks?limit='+limit,422);
  }
  await request(a,'GET','/tasks?limit=50',200);
});

it('rejects a goal from another account on create and edit', async () => {
  const profile = await request(b,'GET','/me',200);
  const goal = { id:randomUUID(), title:'Private goal', description:null, active:true };
  await request(b,'PATCH','/me',200,{expected_version:profile.version,goals:[goal]});
  const own = await request(b,'POST','/tasks',201,{title:'Own goal',goal_id:goal.id});
  expect(own.goal_id).toBe(goal.id);
  await request(a,'POST','/tasks',404,{title:'Foreign goal',goal_id:goal.id});
  const task = await request(a,'POST','/tasks',201,{title:'Keep original goal'});
  await request(a,'PATCH','/tasks/'+task.id,404,{expected_version:task.version,goal_id:goal.id});
  expect((await request(a,'GET','/tasks/'+task.id,200)).task).toEqual(task);
});

it('accepts only one of two concurrent edits with the same version', async () => {
  const item = await request(a,'POST','/tasks',201,{title:'Concurrent edit'});
  const responses = await Promise.all(['First edit','Second edit'].map(title => app.inject({
    method:'PATCH', url:'/api/v1/tasks/'+item.id,
    headers:{authorization:'Bearer '+a}, payload:{title, expected_version:item.version},
  })));
  expect(responses.map(result => result.statusCode).sort()).toEqual([200,409]);
  const current = await request(a,'GET','/tasks/'+item.id,200);
  expect(current.task.version).toBe(item.version+1);
  expect(current.task.title).toBe(responses.find(result => result.statusCode === 200).json().title);
});

it('versions list reorder and archive, and rejects reassignment to a stale or archived list', async () => {
  const source = await request(a,'POST','/lists',201,{name:'Source',sort_order:10});
  const target = await request(a,'POST','/lists',201,{name:'Destination',sort_order:20});
  const item = await request(a,'POST','/tasks',201,{title:'Reassignment check',list_id:source.id});
  const edited = await request(a,'PATCH','/lists/'+target.id,200,{
    expected_version:target.version,name:'Renamed',sort_order:1,archived_at:'2026-12-01T09:00:00Z',
  });
  expect(edited).toMatchObject({name:'Renamed',sort_order:1,version:target.version+1});
  await request(b,'PATCH','/lists/'+target.id,404,{expected_version:edited.version,name:'Foreign edit'});
  await request(a,'POST','/tasks',422,{title:'Archived target',list_id:target.id});
  const url = '/lists/'+source.id+'?expected_version='+source.version+'&target_list_id='+target.id+'&expected_target_version=';
  await request(a,'DELETE',url+target.version,409);
  await request(a,'DELETE',url+edited.version,422);
  expect((await request(a,'GET','/tasks/'+item.id,200)).task.list_id).toBe(source.id);
  const restored = await request(a,'PATCH','/lists/'+target.id,200,{expected_version:edited.version,archived_at:null});
  const lists = (await request(a,'GET','/lists',200)).items;
  expect(lists.findIndex(list=>list.id===target.id)).toBeLessThan(lists.findIndex(list=>list.id===source.id));
  await request(a,'DELETE',url+restored.version,204);
  expect((await request(a,'GET','/tasks/'+item.id,200)).task.list_id).toBe(target.id);
});

it('uses the persisted Inbox and cascades an existing schedule row with task deletion', async () => {
  const item = await request(b,'POST','/tasks',201,{title:'Scheduled manually'});
  const inbox = (await request(b,'GET','/lists',200)).items.find(list=>list.is_inbox);
  expect(item.list_id).toBe(inbox.id);
  await db.transaction(client=>client.query(
    "INSERT INTO schedule_blocks(owner_id,task_id,start_at,end_at,source) VALUES ($1,$2,$3,$4,'manual')",
    [b,item.id,'2026-12-10T12:00:00Z','2026-12-10T13:00:00Z'],
  ));
  expect((await request(b,'GET','/tasks/'+item.id,200)).block.task_id).toBe(item.id);
  await request(b,'DELETE','/tasks/'+item.id+'?expected_version='+item.version,204);
  await db.transaction(async client=>{
    for (const table of ['classifications','schedule_blocks']) {
      expect((await client.query(`SELECT 1 FROM ${table} WHERE owner_id=$1 AND task_id=$2`,[b,item.id])).rowCount).toBe(0);
    }
  });
});

it('can list and open a legacy task without an existing classification', async () => {
  await request(a,'GET','/lists',200);
  const id = randomUUID();
  await db.transaction(client=>client.query('INSERT INTO tasks(id,owner_id,title) VALUES ($1,$2,$3)',[id,a,'Legacy task']));
  const page = await request(a,'GET','/tasks?q=Legacy%20task',200);
  expect(page.items).toEqual([expect.objectContaining({id,classification_status:'manual_required'})]);
  const detail = await request(a,'GET','/tasks/'+id,200);
  expect(detail.classification).toMatchObject({task_id:id,state:'manual_required'});
});

it('persists priority changes, advances task versions, and rejects stale priority edits', async () => {
  const task = await request(a, 'POST', '/tasks', 201, { title: 'Priority persistence test' });
  const moved = await request(a, 'PATCH', `/tasks/${task.id}/priority`, 200, {
    expected_version: task.version,
    quadrant: 'Q2',
  });
  expect(moved).toMatchObject({
    task_id: task.id,
    important: true,
    urgent: false,
    quadrant: 'Q2',
    state: 'classified',
    source: 'manual',
  });

  const detail = await request(a, 'GET', `/tasks/${task.id}`, 200);
  expect(detail.task.version).toBe(task.version + 1);
  expect(detail.classification).toMatchObject({ quadrant: 'Q2', source: 'manual' });

  const history = await db.transaction(client => client.query(
    'SELECT snapshot FROM classification_history WHERE owner_id=$1 AND task_id=$2',
    [a, task.id],
  ));
  expect(history.rows).toHaveLength(1);
  expect(history.rows[0].snapshot.current).toMatchObject({ quadrant: 'Q2', source: 'manual' });

  await request(a, 'PATCH', `/tasks/${task.id}/priority`, 409, {
    expected_version: task.version,
    quadrant: 'Q4',
  });
  const unchanged = await request(a, 'GET', `/tasks/${task.id}`, 200);
  expect(unchanged.task.version).toBe(task.version + 1);
  expect(unchanged.classification.quadrant).toBe('Q2');
});
