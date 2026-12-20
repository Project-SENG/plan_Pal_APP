import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// DC-040 review point 3. Erasure finds owned rows by the `owner_id` column. A table
// that keys a person any other way (user_id, created_by, a member list, a push
// token) would be skipped without an error. This test reads the migrated schema and
// fails unless EVERY table is classified here, and every column that can name a
// person is declared. Adding a table or such a column breaks this test on purpose:
// decide erase, retain or exempt, and write the reason.
//
//   erase  : rows are deleted by the erasure transaction. Must be keyed by owner_id and
//            must reach user_profiles through foreign keys, so a late write after erasure fails.
//   retain : rows survive erasure. Only anonymous or pseudonymous data; `columns` is the full
//            column list so a new column forces a review.
//   exempt : holds no person-linked data (system tables, derived views, one-time links that
//            belong to a retained receipt).
const MAP = {
  user_profiles: { kind: 'erase', userColumns: ['owner_id'] },
  referral_codes: { kind: 'erase', userColumns: ['owner_id'] }, // DC-059
  referral_first_paid: { kind: 'erase', userColumns: ['owner_id'] }, // DC-059
  referral_attributions: { kind: 'erase', userColumns: ['owner_id'] }, // DC-059
  referral_credit_events: { kind: 'erase', userColumns: ['owner_id'] }, // DC-059
  referral_audit: { kind: 'erase', userColumns: ['owner_id'] }, // DC-059
  referral_redemptions: { kind: 'erase', userColumns: ['owner_id'] }, // DC-060: reward reservations; the store reference is kept only as a SHA-256
  referral_redemption_events: { kind: 'erase', userColumns: ['owner_id'] }, // DC-060: append-only log; store event ids are kept only as SHA-256
  profile_goals: { kind: 'erase', userColumns: ['owner_id'] },
  profile_responsibilities: { kind: 'erase', userColumns: ['owner_id'] },
  task_lists: { kind: 'erase', userColumns: ['owner_id'] },
  tasks: { kind: 'erase', userColumns: ['owner_id'] },
  classifications: { kind: 'erase', userColumns: ['owner_id'] },
  classification_history: { kind: 'erase', userColumns: ['owner_id'] },
  classification_history_archive: { kind: 'erase', userColumns: ['owner_id'] }, // DC-046: cold copy of classification_history
  classification_inputs: { kind: 'erase', userColumns: ['owner_id'] },
  availability: { kind: 'erase', userColumns: ['owner_id'] },
  schedule_blocks: { kind: 'erase', userColumns: ['owner_id'] },
  plan_proposals: { kind: 'erase', userColumns: ['owner_id'] },
  command_drafts: { kind: 'erase', userColumns: ['owner_id'] },
  execution_records: { kind: 'erase', userColumns: ['owner_id'] },
  consents: { kind: 'erase', userColumns: ['owner_id'] },
  jobs: { kind: 'erase', userColumns: ['owner_id'] },
  usage_events: { kind: 'erase', userColumns: ['owner_id'] }, // DC-048: metering rows, numbers and labels only
  usage_quota_owner: { kind: 'erase', userColumns: ['owner_id'] }, // DC-048: the owner's quota counters
  store_account_bindings: { kind: 'erase', userColumns: ['owner_id'] }, // DC-056: opaque purchase binding token
  store_subscriptions: { kind: 'erase', userColumns: ['owner_id'] }, // DC-056: store subscription ids and lifecycle state, no receipts
  entitlement_grants: { kind: 'erase', userColumns: ['owner_id'] }, // DC-066: one row per subscription per monthly window; ids, tier and times only
  entitlement_transitions: { kind: 'erase', userColumns: ['owner_id'] }, // DC-066: audit trail of plan changes; ids, tiers, states and times only
  plan_usage: { kind: 'erase', userColumns: ['owner_id'] }, // DC-058: the owner's plan counters for a period
  usage_wallets: { kind: 'erase', userColumns: ['owner_id'] }, // DC-058: bought units; a SHA-256 of the purchase, no receipt
  plan_usage_ledger: { kind: 'erase', userColumns: ['owner_id'] }, // DC-058: one row per reservation, numbers and labels only
  wallet_purchases: { kind: 'erase', userColumns: ['owner_id'] }, // DC-067: one row per verified top-up purchase; a SHA-256 of the purchase, product id and unit counts, no receipt
  budget_period_owner: { kind: 'erase', userColumns: ['owner_id'] }, // DC-065: the owner's money, token and operation counters for a period
  budget_rate_owner: { kind: 'erase', userColumns: ['owner_id'] }, // DC-065: the owner's request windows
  budget_reservation: { kind: 'erase', userColumns: ['owner_id'] }, // DC-065: one row per paid request; ids, labels and numbers only
  budget_spend: { kind: 'erase', userColumns: ['owner_id'] }, // DC-065: append-only spend entries; ids, labels and numbers only
  template_pack_ownership: { kind: 'erase', userColumns: ['owner_id'] }, // DC-073: which paid packs the account owns; pack id, store product id, platform and a SHA-256 of the purchase
  template_pack_purchases: { kind: 'erase', userColumns: ['owner_id'] }, // DC-073: one row per verified pack purchase; a SHA-256 of the purchase, product id and times
  template_imports: { kind: 'erase', userColumns: ['owner_id'] }, // DC-072: ids, pack version and hash of an import; no task content
  store_events: {
    kind: 'retain', userColumns: [], why: 'DC-056 ledger that deduplicates and orders store notifications, so a late or replayed message cannot revive an erased account. Store ids, labels, times and a SHA-256 only: no owner id, receipt, token or payload. DC-060 adds the referral reservation id (a random uuid whose reservation row is erased with the account) and the store offer reference, so a notice that arrived before the purchase was bound can still confirm the redemption.',
    columns: ['auto_renew', 'event_id', 'event_time', 'event_type', 'grace_end', 'mapped_state', 'outcome', 'payload_sha256', 'period_end', 'platform', 'product_id', 'received_at', 'redemption_id', 'redemption_offer', 'subscription_ref'],
  },
  account_deletion_receipts: {
    kind: 'retain', userColumns: ['owner_id'], why: 'The receipt proves the request. owner_id is set to NULL on completion.',
    columns: ['channel', 'completed_at', 'idempotency_key', 'owner_id', 'receipt_id', 'requested_at', 'state', 'updated_at'],
  },
  account_erasure_tombstones: {
    kind: 'retain', userColumns: [], why: 'Pseudonymous SHA-256 of the owner id; blocks resurrection and drives restore replay.',
    columns: ['erased_at', 'owner_digest', 'receipt_id'],
  },
  account_erasure_audit: {
    kind: 'retain', userColumns: [], why: 'Receipt id, step and row counts only. No owner id, email or content.',
    columns: ['detail', 'event', 'id', 'receipt_id', 'recorded_at'],
  },
  revenue_store_transactions: {
    kind: 'retain', userColumns: ['imported_by'], why: 'DC-063 financial record of store transactions. No owner id: store transaction and subscription ids are kept only as SHA-256, with amounts from the store report. imported_by names the staff operator, not an app user.',
    columns: ['currency', 'customer_price_minor', 'imported_at', 'imported_by', 'kind', 'occurred_at', 'offer', 'platform', 'proceeds_minor', 'product_key', 'refunds_sha256', 'report_ref', 'store_fee_minor', 'subscription_sha256', 'tax_minor', 'territory', 'transaction_sha256'],
  },
  revenue_ad_days: {
    kind: 'retain', userColumns: ['imported_by'], why: 'DC-063 daily ad network totals (impressions, clicks, earnings). No person data; imported_by is the staff operator.',
    columns: ['clicks', 'currency', 'day', 'estimated_minor', 'finalized_minor', 'impressions', 'imported_at', 'imported_by', 'network', 'report_ref'],
  },
  revenue_costs: {
    kind: 'retain', userColumns: ['imported_by'], why: 'DC-063 monthly bill lines. No person data; imported_by is the staff operator.',
    columns: ['amount_minor', 'category', 'currency', 'imported_at', 'imported_by', 'month', 'note', 'source_ref'],
  },
  revenue_audit: {
    kind: 'retain', userColumns: [], why: 'DC-063 log of which staff operator imported or read financial data. Counts and periods only; no app user, owner id or amount.',
    columns: ['action', 'at', 'detail', 'id', 'operator'],
  },
  deletion_verification_tokens: { kind: 'exempt', userColumns: [], why: 'SHA-256 of single-use links, bound to a receipt; no person column. Expired links are deleted by the job.' },
  referral_offer_mappings: { kind: 'exempt', userColumns: [], why: 'DC-060: verified store offers (prices, offer ids, sandbox evidence id). No person, key or credential.' },
  template_pack_events: { kind: 'exempt', userColumns: [], why: 'DC-073: store refund notifications seen, so a repeat changes nothing. Store event id, a SHA-256 of the purchase and times; no account id. Dropped after 180 days.' },
  template_pack_refund_notices: { kind: 'exempt', userColumns: [], why: 'DC-073: a refund that arrived before its purchase was bound. A SHA-256 of the purchase and a time; no account id. Dropped after 180 days.' },
  wallet_events: { kind: 'exempt', userColumns: [], why: 'DC-067: store refund notifications seen, so a repeat changes nothing. Store event id, a SHA-256 of the purchase and a time; no person column. Deleted after 180 days.' },
  wallet_refund_notices: { kind: 'exempt', userColumns: [], why: 'DC-067: a refund that arrived before its purchase was bound. A SHA-256 of the purchase and a time; no person column. Deleted after 180 days.' },
  usage_quota_global: { kind: 'exempt', userColumns: [], why: 'DC-048: system-wide counters keyed by unit and time window; no owner column.' },
  budget_period_global: { kind: 'exempt', userColumns: [], why: 'DC-065: system-wide money and operation counters per UTC period; no owner column.' },
  budget_policy: { kind: 'exempt', userColumns: [], why: 'DC-065: versioned ceilings (numbers and a short operator note); no person, no owner column.' },
  provider_protection: { kind: 'exempt', userColumns: [], why: 'DC-048: one row, the system-wide provider protection switch; no owner column.' },
  app_metadata: { kind: 'exempt', userColumns: [], why: 'Application settings.' },
  schema_migrations: { kind: 'exempt', userColumns: [], why: 'Migration ledger.' },
  // DC-069: organizations. Membership is keyed by user_id (not owner_id); the foreign key to user_profiles does the erasure.
  organizations: { kind: 'exempt', userColumns: [], why: 'DC-069: organization name and seat limit; no person column. Removed by a trigger when its last member is erased.' },
  organization_members: { kind: 'cascade', userColumns: ['user_id'], action: 'c', why: 'DC-069: membership row; deleted with the profile (ON DELETE CASCADE). A trigger promotes a successor when the last owner goes.' },
  organization_invitations: { kind: 'cascade', userColumns: ['accepted_by', 'created_by'], action: 'n', why: 'DC-069: stores only a SHA-256 of the token and no email; the two person references are set to NULL when the person is erased.' },
  organization_contracts: { kind: 'exempt', userColumns: [], why: 'DC-070: licensed quantity, period and status of an organization; no person column. Removed with the organization.' },
  organization_invoice_claims: { kind: 'cascade', userColumns: ['claimed_by', 'decided_by'], action: 'n', why: 'DC-070: an invoice reference and a status; the claimer and the deciding operator are set to NULL when their account is erased.' },
  organization_contract_audit: { kind: 'cascade', userColumns: ['actor'], action: 'n', why: 'DC-070: append-only finance audit (references and counts, no contact data). Only the actor id is cleared on erasure; the record itself is kept as the finance evidence.' },
  // DC-071: organization AI budgets. Caps, counters and spend entries are organization data and hold numbers, labels and pseudonymous seat ids only.
  org_budgets: { kind: 'exempt', userColumns: [], why: 'DC-071: caps and funding state of an organization (ASSUMED values); no person column. Removed with the organization.' },
  org_budget_seats: { kind: 'cascade', userColumns: ['user_id'], action: 'n', why: 'DC-071: pseudonymous seat of one person in one organization (the only link from a seat to a person). The link is set to NULL when the account is erased; the seat and its counters stay as organization data.' },
  org_budget_period: { kind: 'exempt', userColumns: [], why: 'DC-071: aggregate money and token counters per organization and period; no person column. Removed with the organization.' },
  org_budget_seat_period: { kind: 'exempt', userColumns: [], why: 'DC-071: counters per pseudonymous seat and period; no person column. Removed with its seat.' },
  org_budget_reservation: { kind: 'exempt', userColumns: [], why: 'DC-071: organization side of one DC-065 reservation; no person column. Goes with the reservation row when the account is erased, and an open one gives its reserved amounts back first (trigger).' },
  org_budget_spend: {
    kind: 'retain', userColumns: [], why: 'DC-071: append-only organization spend entries keyed by operation id. A random seat id, labels and numbers only: no person id, text or title. Organization financial data that outlives the erased account without identifying it.',
    columns: ['basis', 'day_start', 'feature', 'id', 'micros', 'month_start', 'occurred_at', 'operation_id', 'org_id', 'outcome', 'price_version', 'seat_id', 'tokens'],
  },
  task_contract_rows: { kind: 'exempt', userColumns: ['owner_id'], why: 'View over tasks; its rows go with tasks.' },
  wallet_ledger: { kind: 'exempt', userColumns: ['owner_id'], why: 'DC-067: view over usage_wallets and plan_usage_ledger; its rows go with them.' },
};

/** Columns that can name a person, however they are spelled. */
const PERSON_COLUMN = /(^|_)(owner|user|member|author|assignee|invitee|recipient|participant|collaborator|creator|sharer|email|subject|account)(_id|_ids)?$|_by$|(push|device|fcm|apns|session)_?token|^token$/;
/** Table names that would mean sharing or collaboration exists. */
const SHARING_TABLE = /share|member|collab|invit|team|group|participant|subscription|push|device/;

const name = `planpal_dc040_schema_${randomBytes(6).toString('hex')}`;
let admin, client;

const urlFor = database => { const url = new URL(process.env.DATABASE_URL ?? ''); url.pathname = `/${database}`; return url.href; };

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('A loopback DATABASE_URL is required.');
  admin = new pg.Client({ connectionString: url.href }); await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  const run = spawnSync(process.execPath, ['scripts/db/migrate.mjs'], { env: { ...process.env, DATABASE_URL: urlFor(name) }, encoding: 'utf8', windowsHide: true });
  expect(run.status, 'Migrations must succeed').toBe(0);
  client = new pg.Client({ connectionString: urlFor(name) }); await client.connect();
});
afterAll(async () => {
  await client?.end();
  await admin?.query(`DROP DATABASE IF EXISTS "${name}"`);
  await admin?.end();
});

async function tables() {
  const { rows } = await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY 1`);
  return rows.map(row => row.table_name);
}
async function columns(table) {
  const { rows } = await client.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 `, [table]);
  return rows.map(row => row.column_name).sort();
}
/** Columns of a table that reference user_profiles or the auth schema through a foreign key. */
async function userForeignKeys(table) {
  const { rows } = await client.query(`
    SELECT a.attname AS column_name FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_class r ON r.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = r.relnamespace
    JOIN LATERAL unnest(c.conkey) AS k(attnum) ON true JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
    WHERE c.contype = 'f' AND n.nspname = current_schema() AND t.relname = $1
      AND (r.relname = 'user_profiles' OR rn.nspname = 'auth')`, [table]);
  return rows.map(row => row.column_name);
}

describe('DC-040 every table that can hold a person is classified', () => {
  it('has no unclassified and no stale table', async () => {
    const live = await tables();
    expect(live.filter(table => !MAP[table]), 'Unclassified table: add it to MAP as erase, retain or exempt, with a reason.').toEqual([]);
    expect(Object.keys(MAP).filter(table => !live.includes(table)), 'Stale MAP entry.').toEqual([]);
  });

  it('declares every column that can name a person (owner_id, user_id, created_by, member and token style columns, foreign keys to users)', async () => {
    for (const table of await tables()) {
      const named = (await columns(table)).filter(column => PERSON_COLUMN.test(column));
      const keyed = await userForeignKeys(table);
      const found = [...new Set([...named, ...keyed])].sort();
      expect(found, `${table}: person-linked columns changed. Classify the new column, then update MAP.`).toEqual([...MAP[table].userColumns].sort());
    }
  });

  it('erases only through owner_id and every erase table reaches user_profiles by foreign key', async () => {
    const { rows } = await client.query(`
      SELECT t.relname AS child, r.relname AS parent, array_agg(a.attname) AS cols FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_class r ON r.oid = c.confrelid
      JOIN LATERAL unnest(c.conkey) AS k(attnum) ON true JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
      WHERE c.contype = 'f' AND n.nspname = current_schema() GROUP BY c.oid, t.relname, r.relname`);
    // Edges that carry owner_id, so a child row cannot name an owner without its parent chain.
    const parents = new Map();
    for (const row of rows.filter(r => r.cols.includes('owner_id'))) parents.set(row.child, [...(parents.get(row.child) ?? []), row.parent]);
    const reaches = (table, seen = new Set()) => table === 'user_profiles' || (!seen.has(table) && (parents.get(table) ?? []).some(parent => reaches(parent, seen.add(table))));
    for (const [table, entry] of Object.entries(MAP).filter(([, entry]) => entry.kind === 'erase')) {
      expect(entry.userColumns, `${table}: erasure code deletes by owner_id only`).toEqual(['owner_id']);
      expect(reaches(table), `${table}: owner_id must reference user_profiles (directly or through its parent) so a late write for an erased owner is refused`).toBe(true);
    }
  });

  it('lets organization tables (DC-069) follow erasure through their foreign keys to user_profiles', async () => {
    for (const [table, entry] of Object.entries(MAP).filter(([, entry]) => entry.kind === 'cascade')) {
      const { rows } = await client.query(`
        SELECT a.attname AS col, c.confdeltype AS action FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_class r ON r.oid = c.confrelid
        JOIN LATERAL unnest(c.conkey) AS k(attnum) ON true JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        WHERE c.contype = 'f' AND n.nspname = current_schema() AND t.relname = $1 AND r.relname = 'user_profiles'`, [table]);
      expect(rows.map(row => row.col).sort(), `${table}: every person column references user_profiles`).toEqual([...entry.userColumns].sort());
      for (const row of rows) expect(row.action, `${table}.${row.col}: erasure must cascade or null the reference`).toBe(entry.action);
    }
  });

  it('records why each retained or exempt table stays, and freezes the columns of retained tables', async () => {
    for (const [table, entry] of Object.entries(MAP).filter(([, entry]) => entry.kind !== 'erase')) {
      expect(entry.why, `${table}: reason`).toMatch(/\S{3}/);
      if (entry.kind === 'retain') expect(await columns(table), `${table}: a new column on a retained table needs a privacy review`).toEqual([...entry.columns].sort());
    }
  });

  it('has no sharing, collaboration or push-token table beyond the DC-069 organization tables (shared-plan decision)', async () => {
    // DC-040 decision: the schema has no plan sharing. If one is added, decide what erasure
    // does to items the person shared or contributed, extend MAP, and replace this test.
    // DC-056 adds store_subscriptions: a billing record bound to one account, not a sharing or push mechanism (classified in MAP).
    expect((await tables()).filter(table => SHARING_TABLE.test(table) && !['store_subscriptions', 'organization_members', 'organization_invitations'].includes(table))).toEqual([]);
    // Organization administration never holds task data: no organization table references a task table, and none carries owner_id.
    for (const table of ['organizations', 'organization_members', 'organization_invitations', 'organization_contracts', 'organization_invoice_claims', 'organization_contract_audit', 'org_budgets', 'org_budget_seats', 'org_budget_period', 'org_budget_seat_period', 'org_budget_spend']) {
      expect(await columns(table), `${table}: no owner_id`).not.toContain('owner_id');
      const { rows } = await client.query(`SELECT r.relname FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_class r ON r.oid = c.confrelid WHERE c.contype = 'f' AND t.relname = $1`, [table]);
      expect(rows.map(row => row.relname).filter(name => !['organizations', 'user_profiles', 'org_budget_seats'].includes(name)), `${table}: foreign keys`).toEqual([]);
    }
  });
});
