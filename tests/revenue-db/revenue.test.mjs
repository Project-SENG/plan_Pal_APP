import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { OperatorRefused, audit, readOperators, requireOperator } from '../../apps/api/src/modules/revenue/access.ts';
import { ImportError, digest, importAdDays, importCosts, importStoreTransactions, parseCsv } from '../../apps/api/src/modules/revenue/importers.ts';
import { buildReport, monthPeriod, renderReport } from '../../apps/api/src/modules/revenue/report.ts';
import { createScratchDatabase, dropScratchDatabase, migrate } from '../../scripts/db/dc046-lib.mjs';

// DC-063 on a real, fully migrated scratch PostgreSQL database. Every row below is a test fixture, not real revenue.
let scratch; let database; let admin;
const sql = async (text, params) => (await admin.query(text, params)).rows;
const OP = 'finance@example.com';
const NOV = monthPeriod('2026-11');
const csv = (header, rows) => parseCsv([header.join(','), ...rows.map((r) => header.map((h) => r[h] ?? '').join(','))].join('\n'));
const STORE = ['platform', 'transaction_id', 'kind', 'refunds_transaction_id', 'subscription_id', 'product_key', 'offer', 'territory', 'currency', 'customer_price_minor', 'tax_minor', 'store_fee_minor', 'proceeds_minor', 'occurred_at', 'report_ref'];
const tx = (patch = {}) => ({ platform: 'apple', transaction_id: `t-${randomUUID()}`, kind: 'purchase', subscription_id: `s-${randomUUID()}`, product_key: 'pro_monthly', territory: 'US', currency: 'USD',
  customer_price_minor: '1000', tax_minor: '100', store_fee_minor: '135', proceeds_minor: '765', occurred_at: '2026-11-10T12:00:00Z', report_ref: 'apple-financial-2026-11', ...patch });
const store = (rows) => importStoreTransactions(database, OP, csv(STORE, rows));
const ADS = ['network', 'day', 'currency', 'impressions', 'clicks', 'estimated_minor', 'finalized_minor', 'report_ref'];
const COSTS = ['category', 'month', 'currency', 'amount_minor', 'source_ref', 'note'];
const refused = (promise) => promise.then(() => null, (error) => error);

async function owner({ paid = null, taskAt = null, aiMicros = 0, aiAt = '2026-11-05T00:00:00Z' } = {}) {
  const id = randomUUID();
  await sql('INSERT INTO user_profiles(owner_id) VALUES ($1)', [id]);
  if (taskAt) await sql("INSERT INTO tasks(owner_id, title, created_at, updated_at) VALUES ($1, 'fixture', $2, $2)", [id, taskAt]);
  if (aiMicros) await sql(`INSERT INTO usage_events(owner_id, feature, unit, quantity, basis, provider, model, price_version, cost_micros, occurred_at)
    VALUES ($1, 'command', 'ai_job', 1, 'reported', 'test', 'test-model', 'assumed-2026-12-01', $2, $3)`, [id, aiMicros, aiAt]);
  if (paid) await sql(`INSERT INTO store_subscriptions(platform, subscription_ref, owner_id, product_id, tier, state, last_event_at, last_event_id)
    VALUES ('apple', $1, $2, 'planpal.pro', $3, 'active', now(), $4)`, [`sub-${randomUUID()}`, id, paid, `ev-${randomUUID()}`]);
  return id;
}

beforeAll(async () => {
  scratch = await createScratchDatabase('planpal_dc046');
  migrate(scratch.url);
  database = new PostgresDatabase(scratch.url.href);
  admin = new pg.Pool({ connectionString: scratch.url.href, max: 2 });
});
afterAll(async () => { await database?.close(); await admin?.end(); if (scratch) await dropScratchDatabase(scratch.name); });
beforeEach(async () => {
  await sql('TRUNCATE revenue_store_transactions, revenue_ad_days, revenue_costs, revenue_audit, usage_events, store_subscriptions, referral_redemptions CASCADE');
  await sql('DELETE FROM user_profiles');
});

describe('the schema keeps money honest', () => {
  it('refuses a fee split that does not add up, a refund with no original, and an AI cost line', async () => {
    const insert = (patch) => sql(`INSERT INTO revenue_store_transactions(platform, transaction_sha256, kind, refunds_sha256, subscription_sha256, product_key, territory, currency,
      customer_price_minor, tax_minor, store_fee_minor, proceeds_minor, occurred_at, report_ref, imported_by) VALUES ('apple', $1, $2, $3, $1, 'pro_monthly', 'US', 'USD', 1000, $4, 135, 765, now(), 'r', 'op')`,
    [digest('apple', randomUUID()), patch.kind ?? 'purchase', patch.refunds ?? null, patch.tax ?? 100]);
    await expect(insert({ tax: 99 })).rejects.toThrow();
    await expect(insert({ kind: 'refund' })).rejects.toThrow();
    await expect(insert({ refunds: digest('apple', 'x') })).rejects.toThrow();
    await expect(sql("INSERT INTO revenue_costs(category, month, currency, amount_minor, source_ref, imported_by) VALUES ('ai_provider', '2026-11-01', 'USD', 1, 'x', 'op')")).rejects.toThrow();
    await expect(sql("INSERT INTO revenue_costs(category, month, currency, amount_minor, source_ref, imported_by) VALUES ('infrastructure', '2026-11-02', 'USD', 1, 'x', 'op')")).rejects.toThrow();
  });
  it('has no owner, e-mail or raw store id column in any revenue table', async () => {
    const columns = await sql("SELECT table_name, column_name FROM information_schema.columns WHERE table_name LIKE 'revenue_%'");
    expect(columns.length).toBeGreaterThan(20);
    expect(columns.filter((c) => /owner|email|token|receipt|transaction_id|subscription_id|subscription_ref/.test(c.column_name))).toEqual([]);
  });
});

describe('operator access', () => {
  it('refuses anyone not on REVENUE_OPERATORS, and audits the refusal', async () => {
    const operators = readOperators({ REVENUE_OPERATORS: OP });
    expect(await refused(requireOperator(database, operators, 'someone@example.com', 'report'))).toBeInstanceOf(OperatorRefused);
    expect(await refused(requireOperator(database, readOperators({}), OP, 'report'))).toBeInstanceOf(OperatorRefused);
    expect(await refused(requireOperator(database, operators, undefined, 'import_store'))).toBeInstanceOf(OperatorRefused);
    expect(await requireOperator(database, operators, 'Finance@Example.com', 'report')).toBe(OP);
    const rows = await sql('SELECT operator, action, detail FROM revenue_audit ORDER BY id');
    expect(rows).toEqual([
      { operator: 'someone@example.com', action: 'refused', detail: { attempted: 'report' } },
      { operator: OP, action: 'refused', detail: { attempted: 'report' } },
      { operator: 'unknown', action: 'refused', detail: { attempted: 'import_store' } },
    ]);
  });
  it('audits counts and periods, never amounts', async () => {
    await audit(database, OP, 'import_store', { rows: 3, added: 3, unchanged: 0, replaced: 0 });
    expect((await sql('SELECT detail FROM revenue_audit'))[0].detail).toEqual({ rows: 3, added: 3, unchanged: 0, replaced: 0 });
  });
});

describe('store import', () => {
  it('imports once: the same report again adds nothing', async () => {
    const rows = [tx(), tx({ kind: 'renewal' })];
    expect(await store(rows)).toEqual({ rows: 2, added: 2, unchanged: 0, replaced: 0 });
    expect(await store(rows)).toEqual({ rows: 2, added: 0, unchanged: 2, replaced: 0 });
    expect(await sql('SELECT count(*)::int AS n FROM revenue_store_transactions')).toEqual([{ n: 2 }]);
  });
  it('stores digests only, never the store ids', async () => {
    const row = tx({ transaction_id: 'APPLE-TX-777', subscription_id: 'APPLE-SUB-888' });
    await store([row]);
    const dump = JSON.stringify(await sql('SELECT * FROM revenue_store_transactions'));
    expect(dump).not.toContain('APPLE-TX-777');
    expect(dump).not.toContain('APPLE-SUB-888');
    expect(dump).toContain(digest('apple', 'APPLE-TX-777'));
  });
  it('refuses a whole file when one row is wrong, and imports nothing from it', async () => {
    const error = await refused(store([tx(), tx({ customer_price_minor: '12.50' }), tx({ currency: 'usd' }), tx({ tax_minor: '1' })]));
    expect(error).toBeInstanceOf(ImportError);
    expect(error.problems).toEqual(expect.arrayContaining([
      'row 3: customer_price_minor must be a whole number of minor units', 'row 4: currency must be an ISO 4217 code', 'row 5: tax + store fee + proceeds must equal the customer price']));
    expect(await sql('SELECT count(*)::int AS n FROM revenue_store_transactions')).toEqual([{ n: 0 }]);
  });
  it('refuses unknown or missing columns', async () => {
    expect((await refused(importStoreTransactions(database, OP, [{ platform: 'apple', email: 'x' }])))?.problems).toEqual(expect.arrayContaining(['unknown column email', 'missing column transaction_id']));
  });
  it('refuses the same transaction with a different amount, rolling back the whole file', async () => {
    const original = tx({ transaction_id: 'T-1' });
    await store([original]);
    const error = await refused(store([tx(), { ...original, customer_price_minor: '2000', tax_minor: '', store_fee_minor: '', proceeds_minor: '' }]));
    expect(error?.message).toMatch(/different kind, amount or currency/);
    expect(await sql('SELECT count(*)::int AS n FROM revenue_store_transactions')).toEqual([{ n: 1 }]);
  });
  it('refunds: the original must exist (even later in the same file), the currency must match, and they never exceed it', async () => {
    const original = tx({ transaction_id: 'T-9' });
    const refund = (amount, patch = {}) => tx({ kind: 'refund', refunds_transaction_id: 'T-9', subscription_id: original.subscription_id, customer_price_minor: String(amount), tax_minor: '', store_fee_minor: '', proceeds_minor: '', ...patch });
    expect((await refused(store([refund(500)])))?.message).toMatch(/not imported/);
    expect(await store([refund(600), original])).toMatchObject({ added: 2 });
    expect((await refused(store([refund(500)])))?.message).toMatch(/exceed/);
    expect((await refused(store([refund(100, { currency: 'EUR' })])))?.message).toMatch(/different currency/);
    expect(await store([refund(400)])).toMatchObject({ added: 1 });
  });
});

describe('ad and cost import', () => {
  it('replaces an estimated day with the finalized figure instead of adding it twice', async () => {
    const day = (finalized) => csv(ADS, [{ network: 'admob', day: '2026-11-03', currency: 'USD', impressions: '1000', clicks: '7', estimated_minor: '250', finalized_minor: finalized, report_ref: 'admob-2026-11' }]);
    expect(await importAdDays(database, OP, day(''))).toMatchObject({ added: 1, replaced: 0 });
    expect(await importAdDays(database, OP, day('231'))).toMatchObject({ added: 0, replaced: 1 });
    expect(await importAdDays(database, OP, day(''))).toMatchObject({ replaced: 1 });
    expect(await sql('SELECT estimated_minor, finalized_minor FROM revenue_ad_days')).toEqual([{ estimated_minor: '250', finalized_minor: '231' }]);
  });
  it('refuses more clicks than impressions and a duplicate day in one file', async () => {
    const row = { network: 'admob', day: '2026-11-03', currency: 'USD', impressions: '1', clicks: '2', estimated_minor: '1', report_ref: 'r' };
    expect((await refused(importAdDays(database, OP, csv(ADS, [row, row]))))?.problems).toEqual(expect.arrayContaining(['row 2: more clicks than impressions', 'row 3: the same network, day and currency appear twice']));
  });
  it('takes bills once, refuses AI provider cost (it is metered) and a changed amount', async () => {
    const bill = { category: 'infrastructure', month: '2026-11', currency: 'USD', amount_minor: '50000', source_ref: 'cloud-invoice-2026-11#1', note: 'database and API' };
    expect(await importCosts(database, OP, csv(COSTS, [bill]))).toMatchObject({ added: 1 });
    expect(await importCosts(database, OP, csv(COSTS, [bill]))).toMatchObject({ added: 0, unchanged: 1 });
    expect((await refused(importCosts(database, OP, csv(COSTS, [{ ...bill, amount_minor: '1' }]))))?.message).toMatch(/different amount/);
    expect((await refused(importCosts(database, OP, csv(COSTS, [{ ...bill, category: 'ai_provider' }]))))?.problems?.[0]).toMatch(/metered usage/);
  });
});

describe('the report', () => {
  async function month({ proceedsKnown = true, finalized = true, bills = true } = {}) {
    // Two paid owners (one Pro, one Pro Plus), three Free owners, one owner active only in October.
    await owner({ paid: 'pro', taskAt: '2026-11-02T00:00:00Z', aiMicros: 300_000 });
    await owner({ paid: 'pro_plus', aiMicros: 500_000 });
    await owner({ taskAt: '2026-11-03T00:00:00Z', aiMicros: 100_000 });
    await owner({ taskAt: '2026-11-04T00:00:00Z' });
    await owner({ taskAt: '2026-11-30T23:59:59Z' });
    await owner({ taskAt: '2026-10-31T23:59:59Z', aiMicros: 999_000, aiAt: '2026-10-31T23:00:00Z' });
    const pro = tx({ transaction_id: 'P-1' });
    await store([
      pro,
      tx({ product_key: 'pro_plus_monthly', customer_price_minor: '2000', tax_minor: '200', store_fee_minor: '270', proceeds_minor: '1530', offer: 'referral' }),
      tx({ kind: 'refund', refunds_transaction_id: 'P-1', subscription_id: pro.subscription_id, customer_price_minor: '1000', tax_minor: '100', store_fee_minor: '135', proceeds_minor: '765', occurred_at: '2026-11-20T00:00:00Z' }),
      tx({ subscription_id: pro.subscription_id, kind: 'renewal', occurred_at: '2026-11-25T00:00:00Z', ...(proceedsKnown ? {} : { tax_minor: '', store_fee_minor: '', proceeds_minor: '' }) }),
      tx({ currency: 'EUR', territory: 'DE', customer_price_minor: '900', tax_minor: '144', store_fee_minor: '113', proceeds_minor: '643' }),
      tx({ occurred_at: '2026-12-01T00:00:00Z' }),
    ]);
    await importAdDays(database, OP, csv(ADS, [
      { network: 'admob', day: '2026-11-01', currency: 'USD', impressions: '500', clicks: '3', estimated_minor: '100', finalized_minor: '90', report_ref: 'r' },
      { network: 'admob', day: '2026-11-02', currency: 'USD', impressions: '500', clicks: '2', estimated_minor: '100', finalized_minor: finalized ? '95' : '', report_ref: 'r' },
    ]));
    if (bills) await importCosts(database, OP, csv(COSTS, [{ category: 'infrastructure', month: '2026-11', currency: 'USD', amount_minor: '400', source_ref: 'cloud#1' }]));
  }

  it('keeps gross apart from net, by currency, inside the period only', async () => {
    await month();
    const r = await buildReport(database, NOV);
    const usd = r.store.find((s) => s.currency === 'USD');
    expect(usd).toMatchObject({ transactions: 4, refunds: 1, grossMinor: 4000, refundedMinor: 1000, customerNetMinor: 3000, taxMinor: 300, storeFeeMinor: 405, proceedsMinor: 2295, referralOfferTransactions: 1 });
    expect(usd.byProduct.pro_monthly).toEqual({ transactions: 2, grossMinor: 2000, proceedsMinor: 765, subscriptions: 1 });
    expect(r.store.find((s) => s.currency === 'EUR')).toMatchObject({ grossMinor: 900, proceedsMinor: 643 });
  });

  it('counts only finalized ad earnings, AI cost from metering marked ASSUMED, and active accounts', async () => {
    await month();
    const r = await buildReport(database, NOV);
    expect(r.ads).toEqual([{ currency: 'USD', days: 2, impressions: 1000, clicks: 5, estimatedMinor: 200, finalizedMinor: 185, allFinalized: true }]);
    expect(r.ai).toMatchObject({ costMicros: 900_000, events: 3, assumed: true, priceVersions: ['assumed-2026-12-01'], paidMicros: 800_000, freeMicros: 100_000 });
    expect(r.accounts).toEqual({ active: 5, activePaid: 2, activeFree: 3 });
    expect(r.entitlements.active).toEqual({ pro: 1, pro_plus: 1 });
  });

  it('gives contribution per currency and never adds currencies or converts AI cost out of USD', async () => {
    await month();
    const r = await buildReport(database, NOV);
    expect(r.contribution.find((c) => c.currency === 'USD')).toEqual({ currency: 'USD', known: true, missing: [],
      parts: { store_proceeds: 2295, ads_finalized: 185, costs: -400, ai_cost: -90 }, valueMinor: 2295 + 185 - 400 - 90 });
    expect(r.contribution.find((c) => c.currency === 'EUR')).toMatchObject({ known: true, valueMinor: 643, parts: { ai_cost: null } });
  });

  it('says "unknown" instead of guessing when proceeds or final ad earnings are missing', async () => {
    await month({ proceedsKnown: false, finalized: false });
    const r = await buildReport(database, NOV);
    const usd = r.contribution.find((c) => c.currency === 'USD');
    expect(usd).toMatchObject({ known: false, valueMinor: null, missing: ['store proceeds for some transactions', 'finalized ad earnings for some days'] });
    expect(r.store.find((s) => s.currency === 'USD')).toMatchObject({ proceedsMinor: null, taxMinor: null, grossMinor: 4000 });
    // An estimate is never counted as realized: only the finalized day (90) is.
    expect(r.ads[0]).toMatchObject({ estimatedMinor: 200, finalizedMinor: 90, allFinalized: false });
    expect(r.scenarios.find((s) => s.name === 'actual')).toMatchObject({ known: false });
    expect(renderReport(r)).toContain('unknown: missing store proceeds for some transactions');
  });

  it('runs the scenarios on measured numbers, and leaves them unknown without an infrastructure bill', async () => {
    await month();
    const r = await buildReport(database, NOV);
    expect(r.scenarioCurrency).toBe('USD');
    expect(r.scenarios.map((s) => s.name)).toEqual(['actual', 'conversion_1_percent', 'zero_ads', 'max_referral_30_percent', 'worst_case']);
    expect(r.scenarios.every((s) => s.known)).toBe(true);
    expect(r.maxReferralMargin.pro).not.toBeNull();
    await sql('DELETE FROM revenue_costs');
    const without = await buildReport(database, NOV);
    expect(without.scenarios.every((s) => !s.known && s.missing.includes('infrastructure cost (no bill imported for the period)'))).toBe(true);
    const eur = await buildReport(database, NOV, { scenarioCurrency: 'EUR' });
    expect(eur.scenarios[0]).toMatchObject({ known: false });
    expect(eur.scenarios[0].missing).toContain('AI cost in EUR');
  });

  it('reports referral discounts actually given (consumed redemptions only)', async () => {
    const id = await owner();
    const redemption = (state, consumedAt) => sql(`INSERT INTO referral_redemptions(owner_id, idempotency_key, credit_watermark, platform, product_key, territory, mechanism, subscriber_state,
      target_percent, effective_percent, store_product_id, offer_ref, regular_price_minor, offer_price_minor, currency, duration_iso, state, expires_at, consumed_at, created_at)
      VALUES ($1, $2, $3, 'google', 'pro_monthly', 'US', 'google_play_offer', 'active', 20, 20, 'p', 'o', 1499, 1199, 'USD', 'P1M', $4, '2026-11-30T00:00:00Z', $5, '2026-11-01T00:00:00Z')`,
    [id, `key-${randomUUID()}`, Math.floor(Math.random() * 1e9), state, consumedAt]);
    await redemption('consumed', '2026-11-15T00:00:00Z');
    await redemption('consumed', '2026-11-16T00:00:00Z');
    await redemption('reserved', null);
    await redemption('consumed', '2026-12-02T00:00:00Z');
    expect((await buildReport(database, NOV)).referral).toEqual([{ currency: 'USD', consumed: 2, discountMinor: 600, standingDropped: 0 }]);
  });

  it('works on an empty database', async () => {
    const r = await buildReport(database, NOV);
    expect(r).toMatchObject({ store: [], ads: [], costs: [], contribution: [], scenarioCurrency: null, scenarios: [], maxReferralMargin: null });
    expect(renderReport(r)).toContain('(none imported)');
  });
});

describe('the operator command', () => {
  const run = promisify(execFile);
  const cli = (args, env = {}) => run(process.execPath, ['--import', 'tsx', 'scripts/revenue/revenue.mjs', ...args], {
    cwd: path.resolve(import.meta.dirname, '../..'), env: { ...process.env, DATABASE_URL: scratch.url.href, REVENUE_OPERATORS: OP, ...env } }).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));

  it('imports a file, reports, and audits both; refuses an unlisted operator', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dc063-'));
    const file = path.join(dir, 'apple.csv');
    const row = tx();
    writeFileSync(file, `${STORE.join(',')}\n${STORE.map((h) => row[h] ?? '').join(',')}\n`);
    const imported = await cli(['import-store', '--operator', OP, '--file', file]);
    expect(imported).toMatchObject({ code: 0 });
    expect(imported.stdout).toContain('1 new');
    const report = await cli(['report', '--operator', OP, '--from', '2026-11']);
    expect(report.code).toBe(0);
    expect(report.stdout).toContain('# Plan Pal revenue report 2026-11');
    expect(report.stdout).not.toContain(scratch.url.password || '\u0000');
    const denied = await cli(['report', '--operator', 'intruder@example.com', '--from', '2026-11']);
    expect(denied.code).toBe(1);
    expect(denied.stderr).toContain('not allowed');
    expect(denied.stdout).toBe('');
    expect((await sql('SELECT action FROM revenue_audit ORDER BY id')).map((r) => r.action)).toEqual(['import_store', 'report', 'refused']);
  }, 60000);
});
