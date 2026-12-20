// Pure schema definitions. No API, database, provider or UI implementation.
export const ref = name => ({ $ref: `#/$defs/${name}` });
const str = (maxLength, minLength = 0) => ({ type: 'string', minLength, maxLength });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, ...(maximum === undefined ? {} : { maximum }) });
const bool = { type: 'boolean' };
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] });
const array = (items, maxItems, uniqueItems = false) => ({ type: 'array', items, ...(maxItems === undefined ? {} : { maxItems }), ...(uniqueItems ? { uniqueItems } : {}) });
const values = (...items) => ({ enum: items });
export const object = (properties, required = Object.keys(properties), extra = {}) => ({ type: 'object', properties, required, additionalProperties: false, ...extra });
const uuid = { type: 'string', format: 'uuid' };
const utc = { type: 'string', format: 'date-time', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,6})?Z$' };
const version = integer(1);
const expected = { expected_version: ref('Version') };
const title = { ...str(120, 1), pattern: '^\\S(?:[\\s\\S]*\\S)?$' };
const quadrant = values('Q1', 'Q2', 'Q3', 'Q4');
const state = values('manual_required', 'pending', 'classified', 'needs_clarification', 'failed');
const timestamps = { created_at: utc, updated_at: utc };
const idOwner = { id: uuid, owner_id: uuid };
const interval = { start_at: utc, end_at: utc };
const ownedVersioned = { ...idOwner, version };
const taskFields = {
  title, notes: str(2000), duration_minutes: nullable(integer(15, 480)), due_at: nullable(utc),
  goal_id: nullable(uuid), consequence: nullable(str(500)), list_id: uuid,
};
const editFields = { ...taskFields, status: values('open', 'completed') };
const priorityProperties = { important: nullable(bool), urgent: nullable(bool), quadrant: nullable(quadrant) };
const result = (kind, schema) => object({ kind: { const: kind }, value: schema });
export const schemas = {
  UUID: uuid, UTCInstant: utc, Version: version, Quadrant: quadrant, ClassificationState: state,
  IdempotencyKey: { ...str(200, 1), pattern: '^[A-Za-z0-9._:-]+$' },
  Timezone: { ...str(100, 1), description: 'IANA timezone verified server-side against the runtime timezone database; UTC allowed.' },
  Goal: object({ id: uuid, title: { ...str(120, 1), pattern: '\\S' }, description: nullable(str(2000)), active: bool }),
  Responsibility: object({ id: uuid, title: { ...str(120, 1), pattern: '\\S' }, description: nullable(str(2000)), active: bool }),
  UserProfile: object({ owner_id: uuid, version, timezone: ref('Timezone'), goals: array(ref('Goal')), responsibilities: array(ref('Responsibility')), context_version: version, planning_gap_minutes: integer(0, 60) }),
  ProfilePatch: object({ ...expected, timezone: ref('Timezone'), goals: array(ref('Goal')), responsibilities: array(ref('Responsibility')), planning_gap_minutes: integer(0, 60) }, ['expected_version'], { minProperties: 2 }),
  List: object({ ...ownedVersioned, name: { ...str(80, 1), pattern: '^\\S(?:[\\s\\S]*\\S)?$' }, sort_order: integer(0), archived_at: nullable(utc), is_inbox: bool }),
  ListCreate: object({ name: { ...str(80, 1), pattern: '^\\S(?:[\\s\\S]*\\S)?$' }, sort_order: integer(0) }, ['name']),
  ListPatch: object({ ...expected, name: { ...str(80, 1), pattern: '^\\S(?:[\\s\\S]*\\S)?$' }, sort_order: integer(0), archived_at: nullable(utc) }, ['expected_version'], { minProperties: 2 }),
  ListDeleteQuery: object({ ...expected, target_list_id: uuid, expected_target_version: version }, ['expected_version'], { dependentRequired: { target_list_id: ['expected_target_version'], expected_target_version: ['target_list_id'] } }),
  Task: object({ ...ownedVersioned, ...taskFields, status: values('open', 'completed'), classification_status: state, ...timestamps, completed_at: nullable(utc) }),
  TaskCreate: object(taskFields, ['title']),
  // DC-039: same fields plus an optional retry key, so a repeated POST /tasks never adds a second task.
  TaskCreateRequest: object({ ...taskFields, idempotency_key: ref('IdempotencyKey') }, ['title']),
  TaskEditFields: object(editFields, [], { minProperties: 1 }),
  TaskPatch: object({ ...expected, ...editFields }, ['expected_version'], { minProperties: 2 }),
  TaskQuery: object({ status: values('open', 'completed'), q: str(200, 1), quadrant, list_id: uuid, limit: integer(1, 50), cursor: str(2048, 1) }, []),
  TaskPage: object({ items: array(ref('Task'), 50), nextCursor: nullable(str(2048, 1)) }),
  PriorityPatch: object({ ...expected, important: bool, urgent: bool, important_lock: bool, urgent_lock: bool, quadrant }, ['expected_version'], {
    anyOf: [{ required: ['important'] }, { required: ['urgent'] }, { required: ['quadrant'] }, { required: ['important_lock'] }, { required: ['urgent_lock'] }],
  }),
  GoalMatch: object({ goal_id: uuid, reason: str(500, 1) }),
  EvidenceFlag: object({ value: nullable(bool), evidence: nullable(str(2000, 1)) }, undefined, {
    if: { properties: { value: { const: true } }, required: ['value'] }, then: { properties: { evidence: str(2000, 1) } },
  }),
  Evidence: object({ goal_matches: array(ref('GoalMatch'), 5), critical_obligation: ref('EvidenceFlag'), explicit_low_impact: ref('EvidenceFlag'), deadline_candidate: nullable(utc), time_sensitive_consequence: ref('EvidenceFlag'), duration_candidate_minutes: nullable(integer(15, 480)), ambiguities: array(str(500, 1)) }),
  Classification: object({ task_id: uuid, ...priorityProperties, state, source: nullable(values('manual', 'evidence_policy')), explanation: str(2000), reason_codes: array(str(100, 1), undefined, true), evidence_refs: array(str(2000, 1)), policy_version: nullable(str(100, 1)), context_version: version, model_id: nullable(str(200, 1)), classified_at: nullable(utc), important_lock: bool, urgent_lock: bool, stale: bool, evidence: nullable(ref('Evidence')) }),
  ClassifyRequest: object(expected),
  ClarificationAnswer: object({ question_id: str(100, 1), answer: str(2000, 1) }),
  ClarifyRequest: object({ ...expected, answers: { ...array(ref('ClarificationAnswer')), minItems: 1 } }),
  TaskDetail: object({ task: ref('Task'), classification: ref('Classification'), block: nullable(ref('ScheduleBlock')) }),
  ClarifyResult: object({ task: ref('Task'), classification: ref('Classification') }),
  Availability: object({ ...ownedVersioned, ...interval }),
  AvailabilityCreate: object(interval),
  AvailabilityPage: object({ items: array(ref('Availability')) }),
  DateRange: object({ from: utc, to: utc }),
  DeleteQuery: object(expected),
  ScheduleBlock: object({ ...ownedVersioned, task_id: uuid, ...interval, source: values('manual', 'auto'), locked: bool }),
  ScheduleCreate: object({ task_id: uuid, ...interval, expected_task_version: version, expected_schedule_version: version, late_acknowledged: bool }, ['task_id', 'start_at', 'end_at', 'expected_task_version', 'expected_schedule_version']),
  SchedulePatch: object({ ...expected, ...interval, expected_task_version: version, expected_schedule_version: version, locked: bool, late_acknowledged: bool }, ['expected_version', 'expected_task_version', 'expected_schedule_version'], { anyOf: [{ required: ['start_at', 'end_at'] }, { required: ['locked'] }], dependentRequired: { start_at: ['end_at'], end_at: ['start_at'] } }),
  ScheduleDeleteQuery: object({ ...expected, expected_schedule_version: version }),
  SchedulePage: object({ items: array(ref('ScheduleBlock')), schedule_version: version }),
  EntityVersion: object({ id: uuid, version }),
  InputVersions: object({ profile: version, context: version, schedule: version, tasks: array(ref('EntityVersion')), availability: array(ref('EntityVersion')) }),
  Placement: object({ id: uuid, task_id: uuid, ...interval, explanation: str(2000, 1) }),
  Unplaced: object({ task_id: uuid, reason: values('no_availability', 'insufficient_contiguous_time', 'deadline_infeasible', 'missing_duration', 'needs_clarification', 'excluded_quadrant'), explanation: str(2000, 1) }),
  PlanCreate: object({ from: utc, to: utc, include_Q3: bool, include_Q4: bool, replan_task_ids: array(uuid, undefined, true) }, []),
  PlanProposal: object({ ...ownedVersioned, input_versions: ref('InputVersions'), placements: array(ref('Placement')), unchanged_blocks: array(ref('ScheduleBlock')), unplaced: array(ref('Unplaced')), warnings: array(str(2000, 1)), expires_at: utc }),
  PlanApply: object({ ...expected, selected_placement_ids: array(uuid, undefined, true), idempotency_key: ref('IdempotencyKey') }),
  AppliedPlan: object({ proposal_id: uuid, blocks: array(ref('ScheduleBlock')), schedule_version: version }),
  TranscriptionUpload: object({ audio: { type: 'string', format: 'binary', description: 'Multipart file bytes, not JSON/base64. Decode and enforce actual duration <=30 seconds and configured byte limits on server.' } }),
  Transcription: object({ text: str(2000) }),
  CommandInterpret: object({ text: str(2000, 1), timezone_hint: ref('Timezone'), funding_organization_id: uuid }, ['text']),
  TargetTask: object({ task_id: uuid, expected_task_version: version }),
  EditTaskAction: object({ task_id: uuid, expected_task_version: version, changes: ref('TaskEditFields') }),
  UnscheduleAction: object({ block_id: uuid, expected_block_version: version, expected_schedule_version: version }),
  RescheduleAction: object({ block_id: uuid, ...interval, expected_block_version: version, expected_task_version: version, expected_schedule_version: version, late_acknowledged: bool }, ['block_id', 'start_at', 'end_at', 'expected_block_version', 'expected_task_version', 'expected_schedule_version']),
  CommandCandidate: object({ task_id: uuid, title, version }),
  CommandQuestion: object({ id: str(100, 1), question: str(500, 1) }),
  CommandDraft: object({ ...ownedVersioned, intent: nullable(values('create_task', 'edit_task', 'complete_task', 'reopen_task', 'schedule', 'reschedule', 'unschedule', 'generate_plan')), payload: {}, candidates: array(ref('CommandCandidate')), clarification_questions: array(ref('CommandQuestion')), expires_at: utc }),
  CommandPatch: object({ ...expected, edited_payload: ref('ActionPayload'), selected_task_id: uuid }, ['expected_version'], { minProperties: 2 }),
  CommandConfirm: object({ ...expected, idempotency_key: ref('IdempotencyKey') }),
  CommandResult: { oneOf: [result('task', ref('Task')), result('block', ref('ScheduleBlock')), result('plan', ref('PlanProposal')), object({ kind: { const: 'unscheduled' }, task_id: uuid })] },
  ExecutionRecord: object({ owner_id: uuid, idempotency_key: ref('IdempotencyKey'), payload_hash: { type: 'string', pattern: '^[a-f0-9]{64}$' }, result: { oneOf: [ref('AppliedPlan'), ref('CommandResult'), ref('DeletionReceipt'), ref('Task')] }, created_at: utc }),
  FieldError: object({ field: str(300, 1), message: str(500, 1) }),
  ErrorEnvelope: object({ error: object({ code: values('UNAUTHENTICATED', 'NOT_FOUND', 'VERSION_CONFLICT', 'TIME_CONFLICT', 'STALE_PROPOSAL', 'EXPIRED_PROPOSAL', 'IDEMPOTENCY_KEY_REUSED', 'VALIDATION_ERROR', 'RATE_LIMITED', 'QUOTA_EXHAUSTED', 'CONSENT_REQUIRED', 'PROVIDER_UNAVAILABLE', 'INTERNAL_ERROR', 'FORBIDDEN', 'SEAT_LIMIT_REACHED', 'LAST_OWNER_REQUIRED', 'ALREADY_MEMBER', 'CONTRACT_INACTIVE', 'CONTRACT_CONFLICT', 'TEMPLATE_ALREADY_IMPORTED', 'TEMPLATE_PACK_NOT_OWNED', 'ORG_FUNDING_SUSPENDED'), message: str(1000, 1), fieldErrors: array(ref('FieldError')), requestId: str(200, 1), reset_at: utc }, ['code', 'message', 'requestId']) }),
  Consent: object({ owner_id: uuid, version, ai_sharing: bool, document_version: str(100, 1), granted_at: nullable(utc), revoked_at: nullable(utc) }),
  ConsentPatch: object({ ...expected, ai_sharing: bool, document_version: str(100, 1) }),
  // DC-056: verified subscription entitlements. The server decides these from authenticated store state; a client cannot set them.
  PurchaseProof: object({ platform: values('apple', 'google'), token: str(16384, 1) }),
  RestoreRequest: object({ proofs: { ...array(ref('PurchaseProof'), 10), minItems: 1 } }),
  Entitlements: object({
    tier: values('free', 'pro', 'pro_plus'),
    entitlements: array(values('ai', 'voice', 'ad_free'), 3, true),
    state: values('none', 'pending', 'active', 'grace', 'canceled', 'refunded', 'expired'),
    access_until: nullable(utc), auto_renew: bool, store: nullable(values('apple', 'google')),
    // DC-066: how the granting subscription bills (Pro and Pro Plus both come monthly or annual). Null on Free. Informational only.
    billing_period: nullable(values('monthly', 'annual')),
    account_binding_token: uuid, deletion_notice: nullable(str(500, 1)), checked_at: utc,
  }),
  // DC-067: the top-up wallet. Counts and labels only: no store id, receipt, token or price appears in any wallet schema.
  WalletUnit: values('ai_job', 'audio_second'),
  WalletEntry: object({ kind: values('grant', 'debit', 'revoke'), unit: ref('WalletUnit'), units: integer(1, 1000000000), at: utc }),
  WalletView: object({
    balances: object({ ai_job: integer(0, 1000000000), audio_second: integer(0, 1000000000) }),
    entries: array(ref('WalletEntry'), 50),
  }),
  WalletPurchaseResult: object({
    outcome: values('granted', 'duplicate', 'pending', 'refunded'),
    store_finish: values('done', 'on_device', 'retrying', 'not_needed'),
    wallet: ref('WalletView'),
  }),
  // DC-068: the plan allowance, usage and bought units for the usage screen. Numbers and dates only.
  UsageUnitCounts: object({ allowance: integer(0, 1000000000), used: integer(0, 1000000000), wallet: integer(0, 1000000000) }),
  Usage: object({
    tier: values('free', 'pro', 'pro_plus'),
    period_start: utc, period_end: utc,
    units: object({ ai_job: ref('UsageUnitCounts'), audio_second: ref('UsageUnitCounts') }),
  }),
  // DC-068: the top-up catalogue from STORE_TOPUPS. Store product ids are public catalogue identifiers, not purchase data.
  TopUpPack: object({ platform: values('apple', 'google'), product_id: str(150, 1), unit: ref('WalletUnit'), units: integer(1, 100000) }),
  TopUpPackPage: object({ items: array(ref('TopUpPack'), 50) }),
  // DC-069: organizations. Every field here is administrative. Nothing in an organization schema carries or points to task content.
  OrganizationName: { ...str(80, 1), pattern: '^\\S(?:[\\s\\S]*\\S)?$' },
  OrganizationRole: values('owner', 'admin', 'billing', 'member'),
  OrganizationCreate: object({ name: ref('OrganizationName') }),
  Organization: object({ id: uuid, name: ref('OrganizationName'), role: ref('OrganizationRole'), seat_limit: integer(1, 100), seats_used: integer(0, 100), created_at: utc }),
  OrganizationPage: object({ items: array(ref('Organization'), 100) }),
  OrganizationMember: object({ user_id: uuid, role: ref('OrganizationRole'), joined_at: utc }),
  OrganizationMemberPage: object({ items: array(ref('OrganizationMember'), 100) }),
  OrganizationMemberPatch: object({ role: ref('OrganizationRole') }),
  OrganizationInvitationCreate: object({ role: values('admin', 'billing', 'member'), label: str(80, 1) }, ['role']),
  OrganizationInvitation: object({ id: uuid, role: values('admin', 'billing', 'member'), label: nullable(str(80, 1)), created_by: nullable(uuid), created_at: utc, expires_at: utc }),
  OrganizationInvitationCreated: object({ invitation: ref('OrganizationInvitation'), token: str(200, 20) }),
  OrganizationInvitationPage: object({ items: array(ref('OrganizationInvitation'), 200) }),
  OrganizationInvitationAccept: object({ token: str(200, 20) }),
  OrganizationOwnershipTransfer: object({ new_owner_id: uuid }),
  OrganizationSeatsPatch: object({ seat_limit: integer(1, 100) }),
  // DC-061: referral experience. Counts, reward state and offer terms come from the server's ledgers (DC-059, DC-060); the client sends no counts or prices.
  ReferralStatusQuery: object({ platform: values('apple', 'google'), territory: { type: 'string', pattern: '^[A-Z]{2,3}$' } }, []),
  ReferralStatus: object({
    code: { type: 'string', pattern: '^[A-HJKMNP-Z2-9]{10}$' },
    share_url: nullable({ ...str(500, 1), format: 'uri', pattern: '^https://' }),
    friends: object({ joined: integer(0), waiting: integer(0), qualified: integer(0), under_review: integer(0) }),
    rewards_redeemed: integer(0),
    discount_percent: integer(0, 30),
    next_discount_percent: nullable(integer(1, 30)),
    qualification_days: integer(1, 365),
    reward: values('none', 'available', 'in_progress', 'redeemed'),
    campaign: values('open', 'blocked', 'unknown'),
    redemption: nullable(ref('ReferralRedemption')),
    used_code: bool,
  }),
  ReferralCodeEntry: object({ code: str(40, 1) }),
  ReferralCodeAccepted: object({ accepted: { const: true } }),
  ReferralRedeemRequest: object({
    platform: values('apple', 'google'), product_key: values('pro_monthly', 'pro_plus_monthly'),
    territory: { type: 'string', pattern: '^[A-Z]{2,3}$' }, idempotency_key: { ...str(100, 8), pattern: '^[A-Za-z0-9._:-]+$' },
  }),
  ReferralRedemption: object({
    id: uuid, state: values('reserved', 'consumed', 'failed', 'released'),
    platform: values('apple', 'google'), product_key: values('pro_monthly', 'pro_plus_monthly'),
    earned_percent: integer(1, 30), effective_percent: integer(1, 100),
    regular_price_minor: integer(1), offer_price_minor: integer(0), currency: { type: 'string', pattern: '^[A-Z]{3}$' },
    duration: values('P1M'), expires_at: utc, store_product_id: str(150, 1), offer_ref: str(200, 1),
  }),
  ReferralOffer: object({
    outcome: values('reserved', 'replayed', 'in_progress', 'already_redeemed'),
    redemption: ref('ReferralRedemption'),
    authorization: nullable(object({ key_id: str(200, 1), signature: str(4096, 1), issued_at: utc })),
  }),
  // DC-070: contract lifecycle. The client can only claim an invoice is paid; finance decisions are operator-only and audited.
  ContractState: values('none', 'pending', 'active', 'grace', 'expired', 'suspended'),
  OrganizationContract: object({
    organization_id: uuid, state: ref('ContractState'), seat_quantity: nullable(integer(1, 100)), seat_limit: integer(1, 100), seats_used: integer(0, 100),
    starts_at: nullable(utc), ends_at: nullable(utc), grace_ends_at: nullable(utc), days_to_end: nullable(integer(-100000, 100000)), days_to_grace_end: nullable(integer(-100000, 100000)),
    activated_at: nullable(utc), admits_new_members: bool,
  }),
  InvoiceReference: { type: 'string', pattern: '^[A-Za-z0-9._/-]{1,64}$' },
  InvoiceClaimCreate: object({ reference: ref('InvoiceReference'), note: str(200, 1) }, ['reference']),
  InvoiceClaim: object({ id: uuid, reference: ref('InvoiceReference'), note: nullable(str(200, 1)), state: values('claimed', 'verified', 'rejected'), claimed_at: utc, decided_at: nullable(utc) }),
  InvoiceClaimPage: object({ items: array(ref('InvoiceClaim'), 100) }),
  FinanceInvoiceClaim: object({ id: uuid, organization_id: uuid, reference: ref('InvoiceReference'), note: nullable(str(200, 1)), claimed_at: utc }),
  FinanceInvoiceClaimPage: object({ items: array(ref('FinanceInvoiceClaim'), 100) }),
  ContractTerms: object({ seat_quantity: integer(1, 100), starts_at: utc, ends_at: utc, grace_days: integer(0, 90) }),
  ContractDecision: object({ decision: values('verified', 'rejected'), note: str(200, 1) }, ['decision']),
  ContractSuspend: object({ reason: str(200, 1) }),
  ContractAuditEntry: object({ id: integer(1), action: values('terms_set', 'claim_decided', 'activated', 'suspended', 'reinstated'), summary: str(300, 0), at: utc }),
  ContractAuditPage: object({ items: array(ref('ContractAuditEntry'), 200) }),
  // DC-071: organization AI budgets. Numbers, labels and pseudonymous seat labels only: no task text, no prompt, no person id. Every amount is ASSUMED
  // (micro-USD from the assumed price book) until the owner approves the unit economics.
  BudgetCaps: object({ day_micros: integer(0, 1000000000000), day_tokens: integer(0, 1000000000000), month_micros: integer(0, 1000000000000), month_tokens: integer(0, 1000000000000) }),
  BudgetUsage: object({
    operations: integer(0), spent_micros: integer(0), spent_tokens: integer(0), reserved_micros: integer(0), reserved_tokens: integer(0), remaining_micros: integer(0), remaining_tokens: integer(0),
  }),
  BudgetFundingState: values('active', 'suspended', 'not_configured'),
  BudgetPeriodUsage: object({ period_start: utc, period_end: utc, usage: ref('BudgetUsage') }),
  BudgetSeatUsage: object({ seat_label: str(20, 1), active: bool, day: ref('BudgetUsage'), month: ref('BudgetUsage') }),
  BudgetHistoryEntry: object({ period_start: utc, operations: integer(0), spent_micros: integer(0), spent_tokens: integer(0) }),
  OrganizationBudgetReport: object({
    organization_id: uuid, assumed: { const: true }, funding_state: ref('BudgetFundingState'), accepts_funded_calls: bool,
    org_caps: nullable(ref('BudgetCaps')), seat_caps: nullable(ref('BudgetCaps')),
    day: ref('BudgetPeriodUsage'), month: ref('BudgetPeriodUsage'), seats: array(ref('BudgetSeatUsage'), 200), history: array(ref('BudgetHistoryEntry'), 12),
  }),
  OrganizationSeatBudget: object({
    organization_id: uuid, assumed: { const: true }, funding_state: ref('BudgetFundingState'), accepts_funded_calls: bool,
    seat_label: nullable(str(20, 1)), day: ref('BudgetUsage'), month: ref('BudgetUsage'),
  }),
  BudgetExportRow: object({ period_kind: values('day', 'month'), period_start: utc, seat_label: str(20, 1), operations: integer(0), spent_micros: integer(0), spent_tokens: integer(0) }),
  OrganizationBudgetExport: object({ organization_id: uuid, generated_at: utc, assumed: { const: true }, rows: array(ref('BudgetExportRow'), 5000) }),
  OrganizationBudgetSet: object({
    funding_state: values('active', 'suspended'), suspended_reason: str(200, 1), approved: bool, org_caps: ref('BudgetCaps'), seat_caps: ref('BudgetCaps'),
  }, ['funding_state', 'org_caps', 'seat_caps']),
  OrganizationBudgetConfig: object({
    organization_id: uuid, assumed: { const: true }, funding_state: values('active', 'suspended'), approved: bool, org_caps: ref('BudgetCaps'), seat_caps: ref('BudgetCaps'),
  }),
  // DC-072: curated template packs. A pack is declarative data from the reviewed catalog; importing creates ordinary editable tasks.
  TemplateCategory: values('study', 'exam', 'work'),
  LocalDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
  TemplateDue: object({ day: integer(0, 90), time: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' } }),
  TemplateTask: object({ key: str(40, 1), title, notes: str(500), duration_minutes: nullable(integer(15, 480)), due: nullable(ref('TemplateDue')) }),
  TemplateSummary: object({
    id: uuid, slug: str(40, 1), version: integer(1, 999), title: str(80, 1), summary: str(300, 1), category: ref('TemplateCategory'),
    access: values('free', 'paid'), locked: bool, task_count: integer(1, 30), list_name: str(60, 1), last_imported_at: nullable(utc),
  }),
  // DC-073: a paid pack is a non-consumable store product. 'locked' on a paid pack now means "this account does not own it"; a plan does not unlock it.
  TemplateCatalog: object({ items: array(ref('TemplateSummary'), 200), ai_allowance_notice: str(300, 1) }),
  OwnedTemplatePack: object({ pack_id: uuid, status: values('owned', 'revoked'), platform: values('apple', 'google'), acquired_at: utc, revoked_at: nullable(utc) }),
  TemplatePackList: object({ items: array(ref('OwnedTemplatePack'), 200), ai_allowance_notice: str(300, 1) }),
  TemplatePackPurchaseResult: object({
    outcome: values('granted', 'duplicate', 'pending', 'refunded'),
    store_finish: values('done', 'on_device', 'retrying', 'not_needed'),
    pack_id: uuid, items: array(ref('OwnedTemplatePack'), 200), ai_allowance_notice: str(300, 1),
  }),
  TemplatePackRestoreResult: object({ restored: integer(0, 10), skipped: integer(0, 10), items: array(ref('OwnedTemplatePack'), 200), ai_allowance_notice: str(300, 1) }),
  TemplateVersionInfo: object({ version: integer(1, 999), published: ref('LocalDate'), changes: str(300, 1) }),
  TemplateDetail: object({
    id: uuid, slug: str(40, 1), version: integer(1, 999), title: str(80, 1), summary: str(300, 1), category: ref('TemplateCategory'),
    access: values('free', 'paid'), locked: bool, list_name: str(60, 1), tasks: array(ref('TemplateTask'), 30), versions: array(ref('TemplateVersionInfo'), 999),
  }),
  TemplatePreviewRequest: object({ version: integer(1, 999), start_date: ref('LocalDate') }),
  PlannedTemplateTask: object({ key: str(40, 1), title, notes: str(500), duration_minutes: nullable(integer(15, 480)), due_at: nullable(utc) }),
  TemplatePreview: object({
    template_id: uuid, version: integer(1, 999), title: str(80, 1), start_date: ref('LocalDate'), timezone: str(100, 1), list_name: str(60, 1),
    locked: bool, tasks: array(ref('PlannedTemplateTask'), 30),
  }),
  TemplateImportRequest: object({
    template_id: uuid, version: integer(1, 999), start_date: ref('LocalDate'), list_id: nullable(uuid), repeat: bool, idempotency_key: ref('IdempotencyKey'),
  }, ['template_id', 'version', 'start_date', 'idempotency_key']),
  TemplateImport: object({
    id: uuid, template_id: uuid, slug: str(40, 1), version: integer(1, 999), title: str(80, 1), start_date: ref('LocalDate'),
    list_id: nullable(uuid), list_created: bool, task_ids: array(uuid, 30), created_at: utc, undone_at: nullable(utc),
  }),
  TemplateImportPage: object({ items: array(ref('TemplateImport'), 50) }),
  TemplateUndo: object({ import: ref('TemplateImport'), removed: integer(0, 30), kept: integer(0, 30) }),
  JobReference: object({ job_id: uuid, status_url: { type: 'string', pattern: '^/api/v1/jobs/[0-9a-fA-F-]{36}$' } }),
  Job: object({ ...ownedVersioned, kind: values('classification', 'transcription', 'planning'), state: values('queued', 'running', 'succeeded', 'failed', 'cancelled'), source_version: version, context_version: version, attempt: integer(0), max_attempts: integer(1), result: nullable(ref('JobResult')), error: nullable(ref('ErrorEnvelope')), ...timestamps }),
  JobResult: { oneOf: [result('classification', ref('Classification')), result('transcription', ref('Transcription')), result('planning', ref('PlanProposal'))] },
  DeletionRequest: object({ reauthentication_token: str(4096, 1), idempotency_key: ref('IdempotencyKey') }),
  PublicDeletionRequest: object({ email: { type: 'string', format: 'email', maxLength: 254 } }),
  PublicDeletionVerify: object({ verification_token: str(4096, 1), idempotency_key: ref('IdempotencyKey') }),
  PublicDeletionAcknowledgment: object({ message: { const: 'If the request is eligible, verification instructions will be sent.' } }),
  DeletionReceipt: object({ receipt_id: uuid, state: values('requested', 'processing', 'completed'), requested_at: utc, completed_at: nullable(utc) }),
};

// JSON Schema cannot silently accept an inconsistent quadrant/boolean tuple.
const mappings = [['Q1', true, true], ['Q2', true, false], ['Q3', false, true], ['Q4', false, false]];
schemas.Classification.allOf = [
  ...mappings.map(([q, important, urgent]) => ({
    if: { properties: { quadrant: { const: q } }, required: ['quadrant'] },
    then: { properties: { important: { const: important }, urgent: { const: urgent } } },
  })),
  { if: { properties: { quadrant: { type: 'null' } }, required: ['quadrant'] }, then: { anyOf: [{ properties: { important: { type: 'null' } } }, { properties: { urgent: { type: 'null' } } }] } },
  { if: { properties: { state: { const: 'classified' } }, required: ['state'] }, then: { properties: { quadrant, source: values('manual', 'evidence_policy'), classified_at: utc } } },
  { if: { properties: { state: { const: 'manual_required' } }, required: ['state'] }, then: { properties: { quadrant: { type: 'null' }, source: { type: 'null' } } } },
];
schemas.PriorityPatch.allOf = mappings.map(([q, important, urgent]) => ({
  if: { properties: { quadrant: { const: q } }, required: ['quadrant'] }, then: { properties: { important: { const: important }, urgent: { const: urgent } } },
}));
const actions = {
  create_task: 'TaskCreate', edit_task: 'EditTaskAction', complete_task: 'TargetTask', reopen_task: 'TargetTask',
  schedule: 'ScheduleCreate', reschedule: 'RescheduleAction', unschedule: 'UnscheduleAction', generate_plan: 'PlanCreate',
};
schemas.ActionPayload = { anyOf: [...new Set(Object.values(actions))].map(ref) };
schemas.CommandDraft.properties.payload = nullable(ref('ActionPayload'));
schemas.CommandDraft.allOf = [
  ...Object.entries(actions).map(([intent, name]) => ({ if: { properties: { intent: { const: intent } } }, then: { properties: { payload: nullable(ref(name)) } } })),
  { if: { properties: { payload: { type: 'null' } } }, then: { properties: { clarification_questions: { minItems: 1 } } } },
  { if: { properties: { intent: { type: 'null' } } }, then: { properties: { payload: { type: 'null' } } } },
];
schemas.Job.allOf = [
  { if: { properties: { state: { const: 'succeeded' } } }, then: { properties: { result: ref('JobResult'), error: { type: 'null' } } }, else: { properties: { result: { type: 'null' } } } },
  { if: { properties: { state: { const: 'failed' } } }, then: { properties: { error: ref('ErrorEnvelope') } }, else: { properties: { error: { type: 'null' } } } },
  ...['classification', 'transcription', 'planning'].map(kind => ({ if: { properties: { kind: { const: kind }, state: { const: 'succeeded' } } }, then: { properties: { result: { properties: { kind: { const: kind } } } } } })),
];

schemas.Task.allOf = [
  { if: { properties: { status: { const: 'completed' } } }, then: { properties: { completed_at: utc } }, else: { properties: { completed_at: { type: 'null' } } } },
];
schemas.Consent.allOf = [
  { if: { properties: { ai_sharing: { const: true } } }, then: { properties: { granted_at: utc, revoked_at: { type: 'null' } } } },
];
schemas.Entitlements.allOf = [
  { if: { properties: { tier: { const: 'free' } } }, then: { properties: { entitlements: { maxItems: 0 }, access_until: { type: 'null' }, auto_renew: { const: false } }, },
    else: { properties: { entitlements: { minItems: 1 }, access_until: utc, state: values('active', 'grace', 'canceled') } } },
];
schemas.DeletionReceipt.allOf = [
  { if: { properties: { state: { const: 'completed' } } }, then: { properties: { completed_at: utc } }, else: { properties: { completed_at: { type: 'null' } } } },
];
schemas.PlanCreate.dependentRequired = { from: ['to'], to: ['from'] };

// Concrete route names and JSON fields are a reviewable DC-002 design, not claims of deployed endpoints.
export const operations = [];
export const statusErrorCodes = {
  401: ['UNAUTHENTICATED'], 403: ['FORBIDDEN', 'ORG_FUNDING_SUSPENDED', 'TEMPLATE_PACK_NOT_OWNED'], 404: ['NOT_FOUND'],
  409: ['VERSION_CONFLICT', 'TIME_CONFLICT', 'STALE_PROPOSAL', 'EXPIRED_PROPOSAL', 'IDEMPOTENCY_KEY_REUSED', 'SEAT_LIMIT_REACHED', 'LAST_OWNER_REQUIRED', 'ALREADY_MEMBER', 'CONTRACT_INACTIVE', 'CONTRACT_CONFLICT', 'TEMPLATE_ALREADY_IMPORTED'],
  422: ['VALIDATION_ERROR', 'CONSENT_REQUIRED'], 429: ['RATE_LIMITED', 'QUOTA_EXHAUSTED'],
  500: ['INTERNAL_ERROR'], 503: ['PROVIDER_UNAVAILABLE'],
};
function op(method, path, operationId, request, response, status = 200, options = {}) {
  operations.push({ method, path, operationId, request, response, status, ...options });
}
op('get', '/me', 'getMe', null, 'UserProfile');
op('patch', '/me', 'patchMe', 'ProfilePatch', 'UserProfile');
op('post', '/tasks', 'createTask', 'TaskCreateRequest', 'Task', 201);
op('get', '/tasks', 'listTasks', 'TaskQuery', 'TaskPage', 200, { input: 'query' });
op('get', '/tasks/{id}', 'getTask', null, 'TaskDetail');
op('patch', '/tasks/{id}', 'patchTask', 'TaskPatch', 'Task');
op('delete', '/tasks/{id}', 'deleteTask', 'DeleteQuery', null, 204, { input: 'query' });
op('post', '/tasks/{id}/classify', 'classifyTask', 'ClassifyRequest', 'Classification', 200, { async: true, paid: true });
op('post', '/tasks/{id}/clarify', 'clarifyTask', 'ClarifyRequest', 'ClarifyResult', 200, { paid: true });
op('patch', '/tasks/{id}/priority', 'patchPriority', 'PriorityPatch', 'Classification');
op('get', '/availability', 'listAvailability', 'DateRange', 'AvailabilityPage', 200, { input: 'query' });
op('post', '/availability', 'createAvailability', 'AvailabilityCreate', 'Availability', 201);
op('delete', '/availability/{id}', 'deleteAvailability', 'DeleteQuery', null, 204, { input: 'query' });
op('get', '/schedule', 'getSchedule', 'DateRange', 'SchedulePage', 200, { input: 'query' });
op('post', '/schedule', 'createBlock', 'ScheduleCreate', 'ScheduleBlock', 201);
op('patch', '/schedule/{id}', 'patchBlock', 'SchedulePatch', 'ScheduleBlock');
op('delete', '/schedule/{id}', 'deleteBlock', 'ScheduleDeleteQuery', null, 204, { input: 'query' });
op('post', '/plans', 'createPlan', 'PlanCreate', 'PlanProposal', 200, { async: true });
op('post', '/plans/{id}/apply', 'applyPlan', 'PlanApply', 'AppliedPlan', 200, { idempotent: true });
op('post', '/transcriptions', 'transcribe', 'TranscriptionUpload', 'Transcription', 200, { input: 'multipart', async: true, paid: true });
op('post', '/commands/interpret', 'interpretCommand', 'CommandInterpret', 'CommandDraft', 200, { paid: true });
op('patch', '/commands/{id}', 'patchCommand', 'CommandPatch', 'CommandDraft');
op('post', '/commands/{id}/confirm', 'confirmCommand', 'CommandConfirm', 'CommandResult', 200, { idempotent: true });
op('get', '/lists', 'listLists', null, 'ListPage');
op('post', '/lists', 'createList', 'ListCreate', 'List', 201);
op('patch', '/lists/{id}', 'patchList', 'ListPatch', 'List');
op('delete', '/lists/{id}', 'deleteList', 'ListDeleteQuery', null, 204, { input: 'query' });
op('get', '/jobs/{id}', 'getJob', null, 'Job');
op('delete', '/jobs/{id}', 'cancelJob', null, 'Job', 200);
op('get', '/consents', 'getConsent', null, 'Consent');
op('patch', '/consents', 'patchConsent', 'ConsentPatch', 'Consent');
op('get', '/organizations', 'listOrganizations', null, 'OrganizationPage');
op('post', '/organizations', 'createOrganization', 'OrganizationCreate', 'Organization', 201);
op('get', '/organizations/{id}', 'getOrganization', null, 'Organization');
op('get', '/organizations/{id}/members', 'listOrganizationMembers', null, 'OrganizationMemberPage');
op('patch', '/organizations/{id}/members/{user_id}', 'changeMemberRole', 'OrganizationMemberPatch', 'OrganizationMember');
op('delete', '/organizations/{id}/members/{user_id}', 'removeMember', null, null, 204);
op('get', '/organizations/{id}/invitations', 'listOrganizationInvitations', null, 'OrganizationInvitationPage');
op('post', '/organizations/{id}/invitations', 'createOrganizationInvitation', 'OrganizationInvitationCreate', 'OrganizationInvitationCreated', 201);
op('delete', '/organizations/{id}/invitations/{invitation_id}', 'revokeOrganizationInvitation', null, null, 204);
op('post', '/organization-invitations/accept', 'acceptOrganizationInvitation', 'OrganizationInvitationAccept', 'Organization');
op('post', '/organizations/{id}/ownership-transfer', 'transferOrganizationOwnership', 'OrganizationOwnershipTransfer', 'Organization');
op('patch', '/organizations/{id}/seats', 'updateOrganizationSeats', 'OrganizationSeatsPatch', 'Organization');
op('get', '/organizations/{id}/contract', 'getOrganizationContract', null, 'OrganizationContract');
op('get', '/organizations/{id}/invoice-claims', 'listInvoiceClaims', null, 'InvoiceClaimPage');
op('post', '/organizations/{id}/invoice-claims', 'createInvoiceClaim', 'InvoiceClaimCreate', 'InvoiceClaim', 201);
op('get', '/finance/invoice-claims', 'listFinanceInvoiceClaims', null, 'FinanceInvoiceClaimPage');
op('get', '/organizations/{id}/budget', 'getOrganizationBudget', null, 'OrganizationBudgetReport');
op('get', '/organizations/{id}/budget/export', 'exportOrganizationBudget', null, 'OrganizationBudgetExport');
op('get', '/organizations/{id}/budget/me', 'getOrganizationSeatBudget', null, 'OrganizationSeatBudget');
op('put', '/finance/organizations/{id}/budget', 'setOrganizationBudget', 'OrganizationBudgetSet', 'OrganizationBudgetConfig');
op('put', '/finance/organizations/{id}/contract', 'setContractTerms', 'ContractTerms', 'OrganizationContract');
op('post', '/finance/invoice-claims/{claim_id}/decision', 'decideInvoiceClaim', 'ContractDecision', 'OrganizationContract');
op('post', '/finance/organizations/{id}/contract/suspend', 'suspendContract', 'ContractSuspend', 'OrganizationContract');
op('post', '/finance/organizations/{id}/contract/reinstate', 'reinstateContract', null, 'OrganizationContract');
op('get', '/finance/organizations/{id}/contract-audit', 'listContractAudit', null, 'ContractAuditPage');
op('get', '/entitlements', 'getEntitlements', null, 'Entitlements');
op('post', '/entitlements/verify', 'verifyPurchase', 'PurchaseProof', 'Entitlements');
op('post', '/entitlements/restore', 'restorePurchases', 'RestoreRequest', 'Entitlements');
op('get', '/wallet', 'getWallet', null, 'WalletView');
op('post', '/wallet/purchases', 'submitTopUpPurchase', 'PurchaseProof', 'WalletPurchaseResult');
op('get', '/wallet/packs', 'listTopUpPacks', null, 'TopUpPackPage');
op('get', '/usage', 'getUsage', null, 'Usage');
op('get', '/templates', 'listTemplates', null, 'TemplateCatalog');
op('get', '/template-packs', 'listTemplatePacks', null, 'TemplatePackList');
op('post', '/template-packs/purchases', 'submitTemplatePackPurchase', 'PurchaseProof', 'TemplatePackPurchaseResult');
op('post', '/template-packs/restore', 'restoreTemplatePacks', 'RestoreRequest', 'TemplatePackRestoreResult');
op('get', '/templates/{id}', 'getTemplate', null, 'TemplateDetail');
op('post', '/templates/{id}/preview', 'previewTemplate', 'TemplatePreviewRequest', 'TemplatePreview');
op('get', '/template-imports', 'listTemplateImports', null, 'TemplateImportPage');
op('post', '/template-imports', 'importTemplate', 'TemplateImportRequest', 'TemplateImport', 201, { idempotent: true });
op('post', '/template-imports/{id}/undo', 'undoTemplateImport', null, 'TemplateUndo');
op('get', '/referrals', 'getReferralStatus', 'ReferralStatusQuery', 'ReferralStatus', 200, { input: 'query' });
op('post', '/referrals/code', 'enterReferralCode', 'ReferralCodeEntry', 'ReferralCodeAccepted');
op('post', '/referrals/redemptions', 'redeemReferralReward', 'ReferralRedeemRequest', 'ReferralOffer', 200, { idempotent: true });
op('post', '/account/deletion', 'requestAccountDeletion', 'DeletionRequest', 'DeletionReceipt', 202, { idempotent: true });
op('post', '/account/deletion-requests', 'requestPublicDeletion', 'PublicDeletionRequest', 'PublicDeletionAcknowledgment', 202, { public: true });
op('post', '/account/deletion-requests/verify', 'verifyPublicDeletion', 'PublicDeletionVerify', 'DeletionReceipt', 202, { public: true, idempotent: true });
op('get', '/account/deletion-requests/{receipt_id}', 'getDeletionReceipt', null, 'DeletionReceipt', 200, { receipt: true });
schemas.ListPage = object({ items: array(ref('List')) });
export const contractBundle = { $schema: 'https://json-schema.org/draft/2020-12/schema', $id: 'urn:plan-pal:dc-002:contracts:0.1.0', $defs: schemas };
