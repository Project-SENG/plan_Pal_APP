// Fixed, synthetic examples for DC-002. These are not live users/provider results.
export const ids = {
  owner: '10000000-0000-4000-8000-000000000001', other: '10000000-0000-4000-8000-000000000002',
  task: '20000000-0000-4000-8000-000000000001', task2: '20000000-0000-4000-8000-000000000002',
  goal: '30000000-0000-4000-8000-000000000001', list: '40000000-0000-4000-8000-000000000001',
  window: '50000000-0000-4000-8000-000000000001', block: '60000000-0000-4000-8000-000000000001',
  plan: '70000000-0000-4000-8000-000000000001', placement: '71000000-0000-4000-8000-000000000001',
  command: '80000000-0000-4000-8000-000000000001', job: '90000000-0000-4000-8000-000000000001',
};
const t = '2026-11-02T08:00:00Z';
export const interval = { start_at: '2026-11-03T09:00:00Z', end_at: '2026-11-03T09:30:00Z' };
export const range = { from: '2026-11-02T00:00:00Z', to: '2026-11-09T00:00:00Z' };
export const profile = { owner_id: ids.owner, version: 1, timezone: 'Europe/Istanbul', goals: [{ id: ids.goal, title: 'Pass course', description: null, active: true }], responsibilities: [], context_version: 1, planning_gap_minutes: 10 };
export const list = { id: ids.list, owner_id: ids.owner, name: 'Study', sort_order: 1, archived_at: null, is_inbox: false, version: 1 };
export const task = { id: ids.task, owner_id: ids.owner, list_id: ids.list, title: 'Submit assignment', notes: '', duration_minutes: 30, due_at: null, goal_id: null, consequence: null, status: 'open', classification_status: 'manual_required', version: 2, created_at: t, updated_at: t, completed_at: null };
export const classification = { task_id: ids.task, important: null, urgent: null, quadrant: null, state: 'manual_required', source: null, explanation: '', reason_codes: [], evidence_refs: [], policy_version: null, context_version: 1, model_id: null, classified_at: null, important_lock: false, urgent_lock: false, stale: false, evidence: null };
export const classified = { ...classification, important: true, urgent: true, quadrant: 'Q1', state: 'classified', source: 'manual', classified_at: t };
export const block = { id: ids.block, owner_id: ids.owner, task_id: ids.task, ...interval, source: 'manual', locked: true, version: 1 };
export const plan = { id: ids.plan, owner_id: ids.owner, version: 1, input_versions: { profile: 1, context: 1, schedule: 1, tasks: [{ id: ids.task, version: 2 }], availability: [{ id: ids.window, version: 1 }] }, placements: [{ id: ids.placement, task_id: ids.task, ...interval, explanation: 'Synthetic contiguous placement' }], unchanged_blocks: [], unplaced: [], warnings: [], expires_at: '2026-11-02T08:10:00Z' };
export const draft = { id: ids.command, owner_id: ids.owner, intent: 'create_task', payload: { title: 'Submit assignment' }, candidates: [], clarification_questions: [], version: 1, expires_at: '2026-11-02T08:10:00Z' };
export const receipt = { receipt_id: ids.job, state: 'requested', requested_at: t, completed_at: null };
export const error = { error: { code: 'VALIDATION_ERROR', message: 'Invalid field.', requestId: 'synthetic-request-1', fieldErrors: [{ field: 'title', message: 'Required.' }] } };
export const job = { id: ids.job, owner_id: ids.owner, version: 1, kind: 'classification', state: 'queued', source_version: 2, context_version: 1, attempt: 0, max_attempts: 3, result: null, error: null, created_at: t, updated_at: t };
const orgId = '12000000-0000-4000-8000-000000000001';
const org = { id: orgId, name: 'Study group', role: 'owner', seat_limit: 5, seats_used: 1, created_at: t };
const orgMember = { user_id: ids.owner, role: 'owner', joined_at: t };
const orgContract = { organization_id: '12000000-0000-4000-8000-000000000001', state: 'active', seat_quantity: 25, seat_limit: 25, seats_used: 3, starts_at: t, ends_at: '2027-12-01T08:00:00Z', grace_ends_at: '2027-12-15T08:00:00Z', days_to_end: 346, days_to_grace_end: 360, activated_at: t, admits_new_members: true };
const invoiceClaim = { id: '14000000-0000-4000-8000-000000000001', reference: 'FIXTURE-INV-0001', note: null, state: 'claimed', claimed_at: t, decided_at: null };
const orgInvitation = { id: '13000000-0000-4000-8000-000000000001', role: 'member', label: 'Fixture invite', created_at: t, expires_at: '2026-12-09T08:00:00Z' };
export const responseExamples = {
  UserProfile: profile, Task: task, TaskPage: { items: [task], nextCursor: null },
  TaskDetail: { task, classification, block: null }, Classification: classified,
  ClarifyResult: { task: { ...task, classification_status: 'classified' }, classification: classified },
  Availability: { id: ids.window, owner_id: ids.owner, version: 1, ...interval },
  AvailabilityPage: { items: [{ id: ids.window, owner_id: ids.owner, version: 1, ...interval }] },
  ScheduleBlock: block, SchedulePage: { items: [block], schedule_version: 1 },
  PlanProposal: plan, AppliedPlan: { proposal_id: ids.plan, blocks: [block], schedule_version: 2 },
  Transcription: { text: 'Create a task to submit assignment.' }, CommandDraft: draft,
  CommandResult: { kind: 'task', value: task }, List: list, ListPage: { items: [list] }, Job: job,
  Consent: { owner_id: ids.owner, version: 1, ai_sharing: false, document_version: 'fixture-only-v1', granted_at: null, revoked_at: null },
  Organization: org, OrganizationPage: { items: [org] }, OrganizationMember: orgMember, OrganizationMemberPage: { items: [orgMember] },
  OrganizationContract: orgContract, InvoiceClaim: invoiceClaim, InvoiceClaimPage: { items: [invoiceClaim] },
  FinanceInvoiceClaim: { id: invoiceClaim.id, organization_id: orgContract.organization_id, reference: invoiceClaim.reference, note: null, claimed_at: t },
  FinanceInvoiceClaimPage: { items: [{ id: invoiceClaim.id, organization_id: orgContract.organization_id, reference: invoiceClaim.reference, note: null, claimed_at: t }] },
  ContractAuditEntry: { id: 1, action: 'activated', summary: 'Contract activated after invoice FIXTURE-INV-0001 was verified', at: t }, ContractAuditPage: { items: [{ id: 1, action: 'activated', summary: 'Contract activated after invoice FIXTURE-INV-0001 was verified', at: t }] },
  OrganizationInvitation: orgInvitation, OrganizationInvitationPage: { items: [orgInvitation] },
  OrganizationInvitationCreated: { invitation: orgInvitation, token: 'fixture-only-invitation-token-0000000000' },
  Entitlements: { tier: 'pro', entitlements: ['ad_free', 'ai', 'voice'], state: 'active', access_until: '2026-12-02T08:00:00Z', auto_renew: true, store: 'apple', account_binding_token: ids.owner, deletion_notice: 'Deleting your Plan Pal account does not cancel your subscription. Cancel it in your Apple ID subscriptions first.', checked_at: t },
  DeletionReceipt: receipt, PublicDeletionAcknowledgment: { message: 'If the request is eligible, verification instructions will be sent.' },
};
export const requestExamples = {
  ProfilePatch: { expected_version: 1, timezone: 'Europe/Istanbul' },
  TaskCreate: { title: 'Submit assignment' }, TaskCreateRequest: { title: 'Submit assignment', idempotency_key: 'fixture-task-1' }, TaskQuery: { status: 'open', limit: 50 },
  TaskPatch: { expected_version: 2, notes: 'Updated notes' }, DeleteQuery: { expected_version: 1 },
  ClassifyRequest: { expected_version: 2 }, ClarifyRequest: { expected_version: 2, answers: [{ question_id: 'goal', answer: 'Pass course' }] },
  PriorityPatch: { expected_version: 2, important: true, urgent: false, important_lock: true, urgent_lock: true },
  DateRange: range, AvailabilityCreate: interval,
  ScheduleCreate: { task_id: ids.task, ...interval, expected_task_version: 2, expected_schedule_version: 1 },
  SchedulePatch: { expected_version: 1, expected_task_version: 2, expected_schedule_version: 1, ...interval },
  ScheduleDeleteQuery: { expected_version: 1, expected_schedule_version: 1 },
  PlanCreate: { ...range, include_Q3: false, include_Q4: false, replan_task_ids: [] },
  PlanApply: { expected_version: 1, selected_placement_ids: [ids.placement], idempotency_key: 'fixture-plan-1' },
  TranscriptionUpload: { audio: 'synthetic multipart file placeholder; no real recording or transcription' },
  CommandInterpret: { text: 'Create a task to submit assignment.', timezone_hint: 'Europe/Istanbul' },
  CommandPatch: { expected_version: 1, edited_payload: { title: 'Submit revised assignment' } },
  CommandConfirm: { expected_version: 1, idempotency_key: 'fixture-command-1' },
  ListCreate: { name: 'Study' }, ListPatch: { expected_version: 1, sort_order: 2 },
  ListDeleteQuery: { expected_version: 1, target_list_id: ids.list, expected_target_version: 1 },
  ConsentPatch: { expected_version: 1, ai_sharing: false, document_version: 'fixture-only-v1' },
  OrganizationCreate: { name: 'Study group' }, OrganizationMemberPatch: { role: 'admin' }, OrganizationInvitationCreate: { role: 'member', label: 'Fixture invite' },
  OrganizationInvitationAccept: { token: 'fixture-only-invitation-token-0000000000' }, OrganizationOwnershipTransfer: { new_owner_id: ids.other }, OrganizationSeatsPatch: { seat_limit: 8 },
  InvoiceClaimCreate: { reference: 'FIXTURE-INV-0001', note: 'Paid by bank transfer' },
  ContractTerms: { seat_quantity: 25, starts_at: t, ends_at: '2027-12-01T08:00:00Z', grace_days: 14 },
  ContractDecision: { decision: 'verified', note: 'Matched to the finance ledger' }, ContractSuspend: { reason: 'Invoice disputed' },
  PurchaseProof: { platform: 'apple', token: 'fixture-only-proof' },
  RestoreRequest: { proofs: [{ platform: 'apple', token: 'fixture-only-proof' }] },
  DeletionRequest: { reauthentication_token: 'synthetic-never-valid-token', idempotency_key: 'fixture-deletion-1' },
  PublicDeletionRequest: { email: 'synthetic@example.invalid' },
  PublicDeletionVerify: { verification_token: 'synthetic-never-valid-token', idempotency_key: 'fixture-public-deletion-1' },
};
export const adversarial = {
  staleEdit: { id: ids.task, current_version: 2, request: { expected_version: 1, title: 'Stale update' } },
  conflictingBlock: { task_id: ids.task2, ...interval, expected_task_version: 1, expected_schedule_version: 1 },
  foreignList: '40000000-0000-4000-8000-000000000002',
};
