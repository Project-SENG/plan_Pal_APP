import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createValidator } from '../src/validation.mjs';
import { operations, schemas, statusErrorCodes } from '../src/definitions.mjs';
import { requestExamples, responseExamples, ids, task, classification, classified, block, plan, draft, profile, interval, job, error } from '../fixtures/examples.mjs';
const require = createRequire(import.meta.url);
const { default: Ajv2020 } = require('ajv/dist/2020.js');
const addFormats = require('ajv-formats');
const v = createValidator(Ajv2020, addFormats);
const clone = value => structuredClone(value);
const valid = (name, value, context) => assert.equal(v.validate(name, value, context).valid, true, `${name}: ${JSON.stringify(v.validate(name, value, context).errors)}`);
const invalid = (name, value, context) => assert.equal(v.validate(name, value, context).valid, false, name);

test('Section 8 route coverage plus explicit list/job/consent/deletion additions', () => {
  const required = [
    'get /me','patch /me','post /tasks','get /tasks','get /tasks/{id}','patch /tasks/{id}','delete /tasks/{id}',
    'post /tasks/{id}/classify','post /tasks/{id}/clarify','patch /tasks/{id}/priority',
    'get /availability','post /availability','delete /availability/{id}', 'get /schedule','post /schedule','patch /schedule/{id}','delete /schedule/{id}',
    'post /plans','post /plans/{id}/apply','post /transcriptions','post /commands/interpret','patch /commands/{id}','post /commands/{id}/confirm',
    'get /lists','post /lists','patch /lists/{id}','delete /lists/{id}', 'get /jobs/{id}','delete /jobs/{id}',
    'get /organizations/{id}/contract','get /organizations/{id}/invoice-claims','post /organizations/{id}/invoice-claims','get /finance/invoice-claims','put /finance/organizations/{id}/contract','post /finance/invoice-claims/{claim_id}/decision','post /finance/organizations/{id}/contract/suspend','post /finance/organizations/{id}/contract/reinstate','get /finance/organizations/{id}/contract-audit', 'put /finance/organizations/{id}/budget',
    'get /organizations','post /organizations','get /organizations/{id}','get /organizations/{id}/members','patch /organizations/{id}/members/{user_id}','delete /organizations/{id}/members/{user_id}','get /organizations/{id}/invitations','post /organizations/{id}/invitations','delete /organizations/{id}/invitations/{invitation_id}','post /organization-invitations/accept','post /organizations/{id}/ownership-transfer','patch /organizations/{id}/seats', 'get /organizations/{id}/budget', 'get /organizations/{id}/budget/export', 'get /organizations/{id}/budget/me',
    'get /consents','patch /consents','get /entitlements','post /entitlements/verify','post /entitlements/restore','get /wallet','post /wallet/purchases','get /wallet/packs','get /usage','get /templates','get /template-packs','post /template-packs/purchases','post /template-packs/restore','get /templates/{id}','post /templates/{id}/preview','get /template-imports','post /template-imports','post /template-imports/{id}/undo','get /referrals','post /referrals/code','post /referrals/redemptions','post /account/deletion','post /account/deletion-requests','post /account/deletion-requests/verify','get /account/deletion-requests/{receipt_id}',
  ];
  assert.deepEqual(operations.map(op => `${op.method} ${op.path}`).sort(), required.sort());
  assert.equal(new Set(operations.map(op => op.operationId)).size, required.length);
});

for (const op of operations) {
  test(`${op.method.toUpperCase()} ${op.path}: good/bad request and response`, () => {
    const name = op.path.match(/\{([^}]+)\}/)?.[1];
    const request = { params: Object.fromEntries([...op.path.matchAll(/\{([^}]+)\}/g)].map(match => [match[1], ids.task])), query: {}, ...(op.request && op.input !== 'query' ? { body: clone(requestExamples[op.request]) } : {}) };
    if (op.input === 'query') request.query = clone(requestExamples[op.request]);
    assert.equal(v.request(op.operationId, request).valid, true, JSON.stringify(v.request(op.operationId, request).errors));
    const bad = clone(request);
    if (op.request && op.input !== 'query') bad.body.owner_id = ids.other;
    else bad.query.undocumented = 'reject';
    assert.equal(v.request(op.operationId, bad).valid, false);
    if (name) assert.equal(v.request(op.operationId, { ...request, params: { [name]: 'not-a-uuid' } }).valid, false);
    const body = op.response ? clone(responseExamples[op.response]) : undefined;
    assert.equal(v.response(op.operationId, op.status, body).valid, true, JSON.stringify(v.response(op.operationId, op.status, body).errors));
    assert.equal(v.response(op.operationId, op.status, op.response ? {} : { impossible: true }).valid, false);
    for (const code of [401, 404, 409, 422, 429, 503]) {
      assert.equal(v.response(op.operationId, code, { error: { ...error.error, code: statusErrorCodes[code][0] } }).valid, true);
      assert.equal(v.response(op.operationId, code, { error: { code: 'VALIDATION_ERROR', message: 'Missing request ID' } }).valid, false);
    }
    if (op.async) {
      assert.equal(v.response(op.operationId, 202, { job_id: ids.job, status_url: `/api/v1/jobs/${ids.job}` }).valid, true);
      assert.equal(v.response(op.operationId, 202, { job_id: ids.job }).valid, false);
    }
  });
}

test('all quadrant/boolean combinations, including unknown dimensions, enforce the exact mapping', () => {
  for (const important of [true, false, null]) for (const urgent of [true, false, null]) for (const quadrant of ['Q1','Q2','Q3','Q4',null]) {
    const expected = important === null || urgent === null ? null : important ? urgent ? 'Q1' : 'Q2' : urgent ? 'Q3' : 'Q4';
    const c = { ...classification, important, urgent, quadrant, state: 'needs_clarification' };
    assert.equal(v.validate('Classification', c).valid, quadrant === expected, JSON.stringify(c));
  }
  invalid('Classification', { ...classification, quadrant: 'Q4' });
  invalid('Classification', { ...classified, source: null });
  invalid('Classification', { ...classification, state: 'classified' });
  valid('Classification', classified);
  invalid('PriorityPatch', { expected_version: 1, quadrant: 'Q1', important: false });
  valid('PriorityPatch', { expected_version: 1, important_lock: false });
});
test('task field boundaries, nullability, UTC instants and version requirements', () => {
  valid('TaskCreate', { title: 'a' }); valid('TaskCreate', { title: 'a'.repeat(120), notes: 'n'.repeat(2000), duration_minutes: 15 });
  for (const body of [{ title: '' }, { title: '   ' }, { title: ' leading' }, { title: 'trailing ' }, { title: 'a'.repeat(121) }, { title: 'a', duration_minutes: 14 }, { title: 'a', duration_minutes: 481 }, { title: 'a', duration_minutes: 15.5 }, { title: 'a', notes: null }, { title: 'a', due_at: '2026-11-03T09:00:00+03:00' }, { title: 'a', due_at: '2026-02-30T09:00:00Z' }, { title: 'a', consequence: 'x'.repeat(501) }]) invalid('TaskCreate', body);
  valid('TaskCreate', { title: 'a', duration_minutes: null, due_at: null, consequence: null });
  // DC-039: the retry key belongs to POST /tasks only, stays optional, and is never part of a command payload.
  valid('TaskCreateRequest', { title: 'a' }); valid('TaskCreateRequest', { title: 'a', idempotency_key: 'draft-1' });
  invalid('TaskCreateRequest', { title: 'a', idempotency_key: 'has spaces' }); invalid('TaskCreate', { title: 'a', idempotency_key: 'draft-1' });
  invalid('TaskPatch', { title: 'a' }); invalid('TaskPatch', { expected_version: 0, title: 'a' }); invalid('TaskPatch', { expected_version: 1 });
  invalid('TaskQuery', { limit: 51 }); invalid('TaskQuery', { cursor: '' });
  invalid('CommandInterpret', { text: 'x'.repeat(2001) });
  invalid('Task', { ...task, status: 'completed' });
  invalid('Task', { ...task, completed_at: '2026-11-02T08:00:00Z' });
});
test('profile timezone, unique IDs and five active goals/responsibilities', () => {
  invalid('ProfilePatch', { expected_version: 1, timezone: 'Not/AZone' });
  invalid('ProfilePatch', { expected_version: 1, planning_gap_minutes: 61 });
  const p = clone(profile); p.goals.push(clone(p.goals[0])); invalid('UserProfile', p);
  p.goals = Array.from({ length: 6 }, (_, i) => ({ ...profile.goals[0], id: `30000000-0000-4000-8000-00000000000${i + 1}` })); invalid('UserProfile', p);
  p.goals[5].active = false; valid('UserProfile', p);
});
test('interval ordering and 31 LOCAL days include the autumn DST transition', () => {
  invalid('AvailabilityCreate', { ...interval, end_at: interval.start_at });
  invalid('ScheduleCreate', { ...requestExamples.ScheduleCreate, end_at: '2026-11-03T08:00:00Z' });
  invalid('DateRange', { from: '2026-01-01T00:00:00Z', to: '2026-02-02T00:00:00Z' });
  valid('DateRange', { from: '2026-10-15T04:00:00Z', to: '2026-11-15T05:00:00Z' }, { timezone: 'America/New_York' });
  invalid('PlanCreate', { from: '2026-11-02T00:00:00Z' });
  invalid('SchedulePatch', { expected_version: 1, expected_task_version: 1, expected_schedule_version: 1, start_at: interval.start_at });
});
test('strict action drafts support exactly the agreed command set; preview never contains deletion', () => {
  valid('CommandDraft', draft);
  invalid('CommandDraft', { ...draft, intent: 'delete_task' });
  invalid('CommandDraft', { ...draft, intent: 'schedule', payload: { title: 'Wrong action' } });
  invalid('CommandDraft', { ...draft, payload: null });
  valid('CommandDraft', { ...draft, intent: null, payload: null, clarification_questions: [{ id: 'intent', question: 'Which task?' }] });
  invalid('CommandConfirm', { expected_version: 1 });
});
test('response collections reject invalid nested intervals', () => {
  const invalidBlock = { ...block, end_at: block.start_at };
  for (const [operation, body] of [
    ['getSchedule', { ...responseExamples.SchedulePage, items: [invalidBlock] }],
    ['listAvailability', { items: responseExamples.AvailabilityPage.items.map(item => ({ ...item, end_at: item.start_at })) }],
    ['applyPlan', { ...responseExamples.AppliedPlan, blocks: [invalidBlock] }],
  ]) assert.equal(v.response(operation, 200, body).valid, false);
  invalid('TaskDetail', { task, classification, block: invalidBlock });
  invalid('PlanProposal', { ...plan, unchanged_blocks: [invalidBlock] });
});
test('HTTP 500 accepts only the shared INTERNAL_ERROR envelope', () => {
  assert.equal(v.response('getSchedule', 500, { error: { code: 'INTERNAL_ERROR', message: 'Internal server error.', requestId: 'req-1' } }).valid, true);
  assert.equal(v.response('getSchedule', 500, error).valid, false);
});
test('list deletion target version pairs, archive/reorder and bounds', () => {
  invalid('ListCreate', { name: 'x'.repeat(81) }); invalid('ListPatch', { expected_version: 1 });
  invalid('ListDeleteQuery', { expected_version: 1, target_list_id: ids.list });
  invalid('ListDeleteQuery', { expected_version: 1, expected_target_version: 1 });
  valid('ListPatch', { expected_version: 1, archived_at: null });
});
test('task detail associations and classification status cannot contradict each other', () => {
  valid('TaskDetail', { task, classification, block });
  invalid('TaskDetail', { task, classification: { ...classification, task_id: ids.task2 }, block: null });
  invalid('TaskDetail', { task, classification: classified, block: null });
  invalid('TaskDetail', { task, classification, block: { ...block, owner_id: ids.other } });
});
test('plan selection IDs are unique; proposals cannot split one task across placements', () => {
  invalid('PlanApply', { expected_version: 1, selected_placement_ids: [ids.placement, ids.placement], idempotency_key: 'duplicate' });
  invalid('PlanProposal', { ...plan, placements: [plan.placements[0], { ...plan.placements[0], id: ids.task2 }] });
  valid('PlanApply', requestExamples.PlanApply);
});
test('bounded jobs expose only terminal results/errors with matching kind', () => {
  valid('Job', job);
  invalid('Job', { ...job, state: 'succeeded' });
  invalid('Job', { ...job, state: 'failed' });
  valid('Job', { ...job, state: 'succeeded', result: { kind: 'classification', value: classified } });
  invalid('Job', { ...job, state: 'succeeded', result: { kind: 'transcription', value: { text: 'Mismatch' } } });
  invalid('Job', { ...job, attempt: 4 });
});
test('execution keys and payload hash constraints exclude malformed replay records', () => {
  const record = { owner_id: ids.owner, idempotency_key: 'apply-1', payload_hash: 'a'.repeat(64), result: { proposal_id: ids.plan, blocks: [block], schedule_version: 2 }, created_at: '2026-11-02T08:00:00Z' };
  valid('ExecutionRecord', record);
  valid('ExecutionRecord', { ...record, result: responseExamples.Task });
  invalid('ExecutionRecord', { ...record, payload_hash: 'bad' });
  invalid('ExecutionRecord', { ...record, idempotency_key: '' });
});
test('consent, deletion receipt and HTTP errors match their state/status invariants', () => {
  invalid('Consent', { ...responseExamples.Consent, ai_sharing: true });
  valid('Consent', { ...responseExamples.Consent, ai_sharing: true, granted_at: '2026-11-02T08:00:00Z' });
  invalid('DeletionReceipt', { ...responseExamples.DeletionReceipt, state: 'completed' });
  assert.equal(v.response('getMe', 401, error).valid, false);
});
test('OpenAPI validates and references the same schemas without external network resolution', async () => {
  const parser = require('@apidevtools/swagger-parser');
  const yaml = require('js-yaml');
  const doc = yaml.load(readFileSync(new URL('../../../docs/architecture/api.yaml', import.meta.url), 'utf8'));
  const parsed = await parser.validate(structuredClone(doc), { resolve: { external: false } });
  assert.equal(parsed.openapi, '3.1.0');
  assert.deepEqual(Object.keys(doc.components.schemas).sort(), Object.keys(schemas).sort());
  for (const op of operations) {
    assert.equal(doc.paths[op.path][op.method].operationId, op.operationId);
    assert.equal(doc.paths[op.path][op.method].responses[500].$ref, '#/components/responses/Error500');
    assert.deepEqual(doc.paths[op.path][op.method].security, op.public ? [] : [{ [op.receipt ? 'DeletionReceiptToken' : 'BearerAuth']: [] }]);
  }
});
