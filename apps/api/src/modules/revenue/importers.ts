/**
 * DC-063 importers. Each takes rows in Plan Pal's own CSV layout (one per data source, documented in
 * docs/runbooks/revenue-reporting.md) and writes them in one transaction: either the whole file is valid and imported,
 * or nothing is. Store transaction and subscription ids are hashed on the way in and never stored.
 *
 * Double counting is prevented by keys, not by care:
 *   - a store transaction is keyed by its digest: importing a report twice, or the same renewal from two reports, adds nothing;
 *   - refunds point at the transaction they refund, which must exist, and all refunds of one transaction never exceed it;
 *   - an ad day is keyed by network, day and currency: a re-import replaces it (an estimate becomes final, never added twice);
 *   - a cost line is keyed by category, month, currency and the bill's reference.
 */
import { createHash } from 'node:crypto';
import type { DatabaseDependency } from '../../database.js';
import type { Client } from '../domain/http.js';

export const digest = (platform: string, id: string) => createHash('sha256').update(`${platform}:${id}`).digest('hex');

export class ImportError extends Error {
  constructor(readonly problems: readonly string[]) { super(`The file was not imported: ${problems.length} problem(s).\n${problems.slice(0, 20).join('\n')}`); }
}

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF. Returns objects keyed by the header row. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let field = ''; let row: string[] = []; let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { field += '"'; i++; } else if (c === '"') quoted = false; else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); if (row.some((cell) => cell !== '')) rows.push(row); }
  const [header, ...body] = rows;
  if (!header) return [];
  const names = header.map((name) => name.trim());
  return body.map((cells) => Object.fromEntries(names.map((name, i) => [name, (cells[i] ?? '').trim()])));
}

const MINOR = /^\d{1,15}$/;
const optionalMinor = (v: string | undefined) => (v === undefined || v === '' ? null : MINOR.test(v) ? Number(v) : NaN);
const requireColumns = (rows: Record<string, string>[], columns: readonly string[], optional: readonly string[] = []) => {
  if (rows.length === 0) throw new ImportError(['the file has no rows']);
  const present = Object.keys(rows[0]!);
  const missing = columns.filter((c) => !present.includes(c));
  const unknown = present.filter((c) => !columns.includes(c) && !optional.includes(c));
  if (missing.length || unknown.length) throw new ImportError([...missing.map((c) => `missing column ${c}`), ...unknown.map((c) => `unknown column ${c}`)]);
};
const isoTime = (v: string) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v)) ? new Date(v) : null);
const isoDay = (v: string) => (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? v : null);

export type ImportSummary = Readonly<{ rows: number; added: number; unchanged: number; replaced: number }>;

const STORE_COLUMNS = ['platform', 'transaction_id', 'kind', 'refunds_transaction_id', 'subscription_id', 'product_key', 'offer', 'territory', 'currency', 'customer_price_minor', 'tax_minor', 'store_fee_minor', 'proceeds_minor', 'occurred_at', 'report_ref'] as const;
const PRODUCTS = new Set(['pro_monthly', 'pro_annual', 'pro_plus_monthly', 'pro_plus_annual']);

/** Store transactions (purchases, renewals, refunds) from a store financial report. */
export async function importStoreTransactions(database: DatabaseDependency, operator: string, rows: Record<string, string>[]): Promise<ImportSummary> {
  requireColumns(rows, STORE_COLUMNS);
  const problems: string[] = [];
  const parsed = rows.map((r, i) => {
    const at = `row ${i + 2}`;
    if (r.platform !== 'apple' && r.platform !== 'google') problems.push(`${at}: platform must be apple or google`);
    if (!r.transaction_id) problems.push(`${at}: transaction_id is required`);
    if (!r.subscription_id) problems.push(`${at}: subscription_id is required`);
    if (!['purchase', 'renewal', 'refund'].includes(r.kind!)) problems.push(`${at}: kind must be purchase, renewal or refund`);
    if ((r.kind === 'refund') !== Boolean(r.refunds_transaction_id)) problems.push(`${at}: refunds_transaction_id is required for a refund and only for a refund`);
    if (!PRODUCTS.has(r.product_key!)) problems.push(`${at}: unknown product_key`);
    if (r.offer !== '' && r.offer !== 'referral') problems.push(`${at}: offer must be empty or referral`);
    if (!/^[A-Z]{2,3}$/.test(r.territory!)) problems.push(`${at}: territory must be 2 or 3 capital letters`);
    if (!/^[A-Z]{3}$/.test(r.currency!)) problems.push(`${at}: currency must be an ISO 4217 code`);
    const price = optionalMinor(r.customer_price_minor); const tax = optionalMinor(r.tax_minor); const fee = optionalMinor(r.store_fee_minor); const proceeds = optionalMinor(r.proceeds_minor);
    if (price === null || Number.isNaN(price)) problems.push(`${at}: customer_price_minor must be a whole number of minor units`);
    for (const [name, value] of [['tax_minor', tax], ['store_fee_minor', fee], ['proceeds_minor', proceeds]] as const) if (Number.isNaN(value)) problems.push(`${at}: ${name} must be empty or a whole number`);
    if (price !== null && tax !== null && fee !== null && proceeds !== null && ![price, tax, fee, proceeds].some(Number.isNaN) && tax + fee + proceeds !== price) problems.push(`${at}: tax + store fee + proceeds must equal the customer price`);
    const occurred = isoTime(r.occurred_at!); if (!occurred) problems.push(`${at}: occurred_at must be an ISO 8601 time with a zone`);
    if (!r.report_ref || r.report_ref.length > 200) problems.push(`${at}: report_ref is required (the store report's name or id)`);
    const platform = r.platform!;
    return {
      platform, transaction: digest(platform, r.transaction_id!), kind: r.kind!, refunds: r.refunds_transaction_id ? digest(platform, r.refunds_transaction_id) : null,
      subscription: digest(platform, r.subscription_id!), product: r.product_key!, offer: r.offer || null, territory: r.territory!, currency: r.currency!,
      price, tax, fee, proceeds, occurred, report: r.report_ref!,
    };
  });
  const keys = parsed.map((p) => `${p.platform}:${p.transaction}`);
  keys.forEach((k, i) => { if (keys.indexOf(k) !== i) problems.push(`row ${i + 2}: the same transaction appears twice in this file`); });
  if (problems.length) throw new ImportError(problems);

  return database.transaction!(async (client) => {
    let added = 0; let unchanged = 0;
    // Originals first, so a refund in the same file finds the transaction it refunds.
    for (const p of [...parsed].sort((a, b) => Number(a.kind === 'refund') - Number(b.kind === 'refund'))) {
      if (p.refunds) await checkRefund(client, p);
      const inserted = await client.query(`
        INSERT INTO revenue_store_transactions(platform, transaction_sha256, kind, refunds_sha256, subscription_sha256, product_key, offer, territory, currency,
          customer_price_minor, tax_minor, store_fee_minor, proceeds_minor, occurred_at, report_ref, imported_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT (platform, transaction_sha256) DO NOTHING`,
      [p.platform, p.transaction, p.kind, p.refunds, p.subscription, p.product, p.offer, p.territory, p.currency, p.price, p.tax, p.fee, p.proceeds, p.occurred, p.report, operator]);
      if (inserted.rowCount === 1) added++;
      else {
        // Seen before: it must be the same transaction. A different amount for the same id means a wrong report.
        const same = await client.query(`SELECT 1 FROM revenue_store_transactions WHERE platform=$1 AND transaction_sha256=$2 AND kind=$3 AND customer_price_minor=$4 AND currency=$5`,
          [p.platform, p.transaction, p.kind, p.price, p.currency]);
        if (same.rowCount !== 1) throw new ImportError([`a transaction already imported with a different kind, amount or currency (report ${p.report})`]);
        unchanged++;
      }
    }
    return { rows: parsed.length, added, unchanged, replaced: 0 };
  });
}

async function checkRefund(client: Client, p: { platform: string; refunds: string | null; currency: string; price: number | null; transaction: string }) {
  const original = await client.query<{ customer_price_minor: string; currency: string; kind: string }>(
    'SELECT customer_price_minor::text, currency, kind FROM revenue_store_transactions WHERE platform=$1 AND transaction_sha256=$2 FOR UPDATE', [p.platform, p.refunds]);
  const row = original.rows[0];
  if (!row || row.kind === 'refund') throw new ImportError(['a refund points at a transaction that is not imported (import the purchase or renewal first)']);
  if (row.currency !== p.currency) throw new ImportError(['a refund is in a different currency than the transaction it refunds']);
  const already = await client.query<{ sum: string }>(
    "SELECT coalesce(sum(customer_price_minor), 0)::text AS sum FROM revenue_store_transactions WHERE platform=$1 AND refunds_sha256=$2 AND transaction_sha256 <> $3", [p.platform, p.refunds, p.transaction]);
  if (Number(already.rows[0]!.sum) + (p.price ?? 0) > Number(row.customer_price_minor)) throw new ImportError(['refunds of one transaction would exceed what was paid for it']);
}

const AD_COLUMNS = ['network', 'day', 'currency', 'impressions', 'clicks', 'estimated_minor', 'finalized_minor', 'report_ref'] as const;

/** Ad earnings per day from the network's report. A re-import of a day replaces it. */
export async function importAdDays(database: DatabaseDependency, operator: string, rows: Record<string, string>[]): Promise<ImportSummary> {
  requireColumns(rows, AD_COLUMNS);
  const problems: string[] = [];
  const parsed = rows.map((r, i) => {
    const at = `row ${i + 2}`;
    if (r.network !== 'admob' && r.network !== 'sponsored') problems.push(`${at}: network must be admob or sponsored`);
    const day = isoDay(r.day!); if (!day) problems.push(`${at}: day must be YYYY-MM-DD`);
    if (!/^[A-Z]{3}$/.test(r.currency!)) problems.push(`${at}: currency must be an ISO 4217 code`);
    const nums = ['impressions', 'clicks', 'estimated_minor'].map((name) => { const v = optionalMinor(r[name]); if (v === null || Number.isNaN(v)) problems.push(`${at}: ${name} must be a whole number`); return v ?? 0; });
    const finalized = optionalMinor(r.finalized_minor); if (Number.isNaN(finalized)) problems.push(`${at}: finalized_minor must be empty or a whole number`);
    if (nums[1]! > nums[0]!) problems.push(`${at}: more clicks than impressions`);
    if (!r.report_ref) problems.push(`${at}: report_ref is required`);
    return { network: r.network!, day, currency: r.currency!, impressions: nums[0]!, clicks: nums[1]!, estimated: nums[2]!, finalized, report: r.report_ref! };
  });
  const keys = parsed.map((p) => `${p.network}:${p.day}:${p.currency}`);
  keys.forEach((k, i) => { if (keys.indexOf(k) !== i) problems.push(`row ${i + 2}: the same network, day and currency appear twice`); });
  if (problems.length) throw new ImportError(problems);
  return database.transaction!(async (client) => {
    let added = 0; let replaced = 0;
    for (const p of parsed) {
      const { rows: out } = await client.query<{ inserted: boolean }>(`
        INSERT INTO revenue_ad_days(network, day, currency, impressions, clicks, estimated_minor, finalized_minor, report_ref, imported_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (network, day, currency) DO UPDATE SET impressions=EXCLUDED.impressions, clicks=EXCLUDED.clicks, estimated_minor=EXCLUDED.estimated_minor,
          finalized_minor=coalesce(EXCLUDED.finalized_minor, revenue_ad_days.finalized_minor), report_ref=EXCLUDED.report_ref, imported_by=EXCLUDED.imported_by, imported_at=now()
        RETURNING (xmax = 0) AS inserted`, [p.network, p.day, p.currency, p.impressions, p.clicks, p.estimated, p.finalized, p.report, operator]);
      if (out[0]!.inserted) added++; else replaced++;
    }
    return { rows: parsed.length, added, unchanged: 0, replaced };
  });
}

const COST_COLUMNS = ['category', 'month', 'currency', 'amount_minor', 'source_ref'] as const;
const CATEGORIES = new Set(['infrastructure', 'store_program', 'ad_operations', 'other']);

/** Cost lines from real bills. AI provider cost is not accepted here (it comes from DC-048 metering). */
export async function importCosts(database: DatabaseDependency, operator: string, rows: Record<string, string>[]): Promise<ImportSummary> {
  requireColumns(rows, COST_COLUMNS, ['note']);
  const problems: string[] = [];
  const parsed = rows.map((r, i) => {
    const at = `row ${i + 2}`;
    if (r.category === 'ai_provider') problems.push(`${at}: AI provider cost comes from metered usage (DC-048); do not import it`);
    else if (!CATEGORIES.has(r.category!)) problems.push(`${at}: category must be infrastructure, store_program, ad_operations or other`);
    const month = /^\d{4}-\d{2}$/.test(r.month!) ? `${r.month}-01` : null; if (!month) problems.push(`${at}: month must be YYYY-MM`);
    if (!/^[A-Z]{3}$/.test(r.currency!)) problems.push(`${at}: currency must be an ISO 4217 code`);
    const amount = optionalMinor(r.amount_minor); if (!amount) problems.push(`${at}: amount_minor must be a positive whole number`);
    if (!r.source_ref) problems.push(`${at}: source_ref is required (the bill or invoice line)`);
    if ((r.note ?? '').length > 300) problems.push(`${at}: note is longer than 300 characters`);
    return { category: r.category!, month, currency: r.currency!, amount, source: r.source_ref!, note: r.note || null };
  });
  if (problems.length) throw new ImportError(problems);
  return database.transaction!(async (client) => {
    let added = 0; let unchanged = 0;
    for (const p of parsed) {
      const inserted = await client.query(`
        INSERT INTO revenue_costs(category, month, currency, amount_minor, source_ref, note, imported_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (category, month, currency, source_ref) DO NOTHING`, [p.category, p.month, p.currency, p.amount, p.source, p.note, operator]);
      if (inserted.rowCount === 1) added++;
      else {
        const same = await client.query('SELECT 1 FROM revenue_costs WHERE category=$1 AND month=$2 AND currency=$3 AND source_ref=$4 AND amount_minor=$5', [p.category, p.month, p.currency, p.source, p.amount]);
        if (same.rowCount !== 1) throw new ImportError([`cost line ${p.source} was already imported with a different amount`]);
        unchanged++;
      }
    }
    return { rows: parsed.length, added, unchanged, replaced: 0 };
  });
}
