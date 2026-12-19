/**
 * DC-063: the monthly revenue reconciliation and contribution report. Read-only.
 *
 * Every figure is per currency: amounts in different currencies are never added and no exchange rate is assumed.
 * Gross (what customers paid) is reported apart from net (what the stores pay out). Net is "complete" only when every
 * transaction in the period carried its proceeds; otherwise contribution is "unknown". Ad earnings count as realized
 * only when the network has finalized them. AI cost comes from DC-048 metering (USD, priced by the price book, so an
 * ASSUMPTION while the price book holds placeholders). Referral discounts come from consumed DC-060 redemptions.
 */
import type { DatabaseDependency } from '../../database.js';
import { MAX_REFERRAL_PERCENT, type ScenarioInputs, marginAfterMaxReferral, scenarios, type Scenario } from './scenarios.js';

export type Period = Readonly<{ from: string; to: string; start: string; end: string }>;

/** Whole UTC months, `from` and `to` as YYYY-MM, both included. */
export function monthPeriod(from: string, to: string = from): Period {
  const month = /^(\d{4})-(0[1-9]|1[0-2])$/;
  const a = month.exec(from); const b = month.exec(to);
  if (!a || !b) throw new RangeError('Months must be YYYY-MM.');
  if (to < from) throw new RangeError('The last month is before the first.');
  const startDate = new Date(Date.UTC(Number(a[1]), Number(a[2]) - 1, 1));
  const endDate = new Date(Date.UTC(Number(b[1]), Number(b[2]), 1));
  if ((endDate.getUTCFullYear() - startDate.getUTCFullYear()) * 12 + endDate.getUTCMonth() - startDate.getUTCMonth() > 24) throw new RangeError('At most 24 months.');
  return { from, to, start: startDate.toISOString(), end: endDate.toISOString() };
}

export type StoreFigures = Readonly<{
  currency: string;
  transactions: number;
  refunds: number;
  grossMinor: number;
  refundedMinor: number;
  /** Customer payments after refunds, taxes still included. */
  customerNetMinor: number;
  taxMinor: number | null;
  storeFeeMinor: number | null;
  /** Store proceeds after refunds. Null when any transaction in the period lacks proceeds. */
  proceedsMinor: number | null;
  referralOfferTransactions: number;
  byProduct: Readonly<Record<string, { transactions: number; grossMinor: number; proceedsMinor: number | null; subscriptions: number }>>;
}>;

export type AdFigures = Readonly<{ currency: string; days: number; impressions: number; clicks: number; estimatedMinor: number; finalizedMinor: number; allFinalized: boolean }>;

export type Report = Readonly<{
  period: Period;
  store: readonly StoreFigures[];
  ads: readonly AdFigures[];
  costs: readonly Readonly<{ currency: string; category: string; amountMinor: number; lines: number }>[];
  ai: Readonly<{ currency: 'USD'; costMicros: number; events: number; priceVersions: readonly string[]; assumed: boolean; freeMicros: number; paidMicros: number }>;
  referral: readonly Readonly<{ currency: string; consumed: number; discountMinor: number; standingDropped: number }>[];
  entitlements: Readonly<{ active: Readonly<Record<'pro' | 'pro_plus', number>>; grace: number; canceled: number; refunded: number; expired: number }>;
  accounts: Readonly<{ active: number; activePaid: number; activeFree: number }>;
  contribution: readonly Readonly<{ currency: string; known: boolean; valueMinor: number | null; missing: readonly string[]; parts: Readonly<Record<string, number | null>> }>[];
  scenarioCurrency: string | null;
  scenarios: readonly Scenario[];
  maxReferralMargin: Readonly<Record<'pro' | 'pro_plus', number | null>> | null;
}>;

const n = (v: string | number | null | undefined) => (v === null || v === undefined ? 0 : Number(v));
const tierOf = (product: string): 'pro' | 'pro_plus' => (product.startsWith('pro_plus') ? 'pro_plus' : 'pro');
/** USD micros to USD cents, the only conversion done (same currency, fixed exponent). */
const microsToCents = (micros: number) => micros / 10_000;

export async function buildReport(database: DatabaseDependency, period: Period, options: { scenarioCurrency?: string } = {}): Promise<Report> {
  if (!database.transaction) throw new Error('Data service is unavailable.');
  return database.transaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const range = [period.start, period.end];

    const storeRows = (await client.query<{
      currency: string; product_key: string; kind: string; offer: string | null; count: string; price: string; tax: string | null; tax_missing: string; fee: string | null; fee_missing: string;
      proceeds: string | null; proceeds_missing: string; subscriptions: string;
    }>(`
      SELECT currency, product_key, kind, offer, count(*)::text AS count, sum(customer_price_minor)::text AS price,
        sum(tax_minor)::text AS tax, count(*) FILTER (WHERE tax_minor IS NULL)::text AS tax_missing,
        sum(store_fee_minor)::text AS fee, count(*) FILTER (WHERE store_fee_minor IS NULL)::text AS fee_missing,
        sum(proceeds_minor)::text AS proceeds, count(*) FILTER (WHERE proceeds_minor IS NULL)::text AS proceeds_missing,
        count(DISTINCT subscription_sha256)::text AS subscriptions
      FROM revenue_store_transactions WHERE occurred_at >= $1 AND occurred_at < $2
      GROUP BY currency, product_key, kind, offer ORDER BY currency, product_key, kind`, range)).rows;
    // Paying subscriptions per currency and plan (distinct across purchase and renewal rows).
    const payers = (await client.query<{ currency: string; product_key: string; subscriptions: string }>(`
      SELECT currency, product_key, count(DISTINCT subscription_sha256)::text AS subscriptions FROM revenue_store_transactions
      WHERE occurred_at >= $1 AND occurred_at < $2 AND kind <> 'refund' GROUP BY currency, product_key`, range)).rows;

    const store = new Map<string, {
      transactions: number; refunds: number; gross: number; refunded: number; tax: number; taxMissing: number; fee: number; feeMissing: number;
      proceeds: number; proceedsMissing: number; referral: number; byProduct: Record<string, { transactions: number; grossMinor: number; proceeds: number; missing: number; subscriptions: number }>;
    }>();
    for (const row of storeRows) {
      const s = store.get(row.currency) ?? { transactions: 0, refunds: 0, gross: 0, refunded: 0, tax: 0, taxMissing: 0, fee: 0, feeMissing: 0, proceeds: 0, proceedsMissing: 0, referral: 0, byProduct: {} };
      store.set(row.currency, s);
      const sign = row.kind === 'refund' ? -1 : 1;
      const p = (s.byProduct[row.product_key] ??= { transactions: 0, grossMinor: 0, proceeds: 0, missing: 0, subscriptions: 0 });
      s.transactions += n(row.count);
      if (row.kind === 'refund') { s.refunds += n(row.count); s.refunded += n(row.price); } else { s.gross += n(row.price); p.grossMinor += n(row.price); p.transactions += n(row.count); }
      if (row.offer === 'referral' && row.kind !== 'refund') s.referral += n(row.count);
      s.tax += sign * n(row.tax); s.taxMissing += n(row.tax_missing);
      s.fee += sign * n(row.fee); s.feeMissing += n(row.fee_missing);
      s.proceeds += sign * n(row.proceeds); s.proceedsMissing += n(row.proceeds_missing);
      p.proceeds += sign * n(row.proceeds); p.missing += n(row.proceeds_missing);
    }
    for (const row of payers) { const s = store.get(row.currency); if (s?.byProduct[row.product_key]) s.byProduct[row.product_key]!.subscriptions = n(row.subscriptions); }
    const storeFigures: StoreFigures[] = [...store].map(([currency, s]) => ({
      currency, transactions: s.transactions, refunds: s.refunds, grossMinor: s.gross, refundedMinor: s.refunded, customerNetMinor: s.gross - s.refunded,
      taxMinor: s.taxMissing ? null : s.tax, storeFeeMinor: s.feeMissing ? null : s.fee, proceedsMinor: s.proceedsMissing ? null : s.proceeds,
      referralOfferTransactions: s.referral,
      byProduct: Object.fromEntries(Object.entries(s.byProduct).map(([key, p]) => [key, { transactions: p.transactions, grossMinor: p.grossMinor, proceedsMinor: p.missing ? null : p.proceeds, subscriptions: p.subscriptions }])),
    }));

    const ads: AdFigures[] = (await client.query<{ currency: string; days: string; impressions: string; clicks: string; estimated: string; finalized: string; unfinalized: string }>(`
      SELECT currency, count(*)::text AS days, sum(impressions)::text AS impressions, sum(clicks)::text AS clicks, sum(estimated_minor)::text AS estimated,
        coalesce(sum(finalized_minor), 0)::text AS finalized, count(*) FILTER (WHERE finalized_minor IS NULL)::text AS unfinalized
      FROM revenue_ad_days WHERE day >= $1::timestamptz::date AND day < $2::timestamptz::date GROUP BY currency ORDER BY currency`, range)).rows
      .map((r) => ({ currency: r.currency, days: n(r.days), impressions: n(r.impressions), clicks: n(r.clicks), estimatedMinor: n(r.estimated), finalizedMinor: n(r.finalized), allFinalized: n(r.unfinalized) === 0 }));

    const costs = (await client.query<{ currency: string; category: string; amount: string; lines: string }>(`
      SELECT currency, category, sum(amount_minor)::text AS amount, count(*)::text AS lines FROM revenue_costs
      WHERE month >= $1::timestamptz::date AND month < $2::timestamptz::date GROUP BY currency, category ORDER BY currency, category`, range)).rows
      .map((r) => ({ currency: r.currency, category: r.category, amountMinor: n(r.amount), lines: n(r.lines) }));

    // Paid = an owner whose subscription is active or in grace now. Free = every other active owner.
    const paidOwners = `SELECT DISTINCT owner_id FROM store_subscriptions WHERE state IN ('active', 'grace')`;
    const aiRow = (await client.query<{ cost: string; events: string; versions: string[] | null; paid: string }>(`
      SELECT coalesce(sum(cost_micros), 0)::text AS cost, count(*)::text AS events, array_agg(DISTINCT price_version) AS versions,
        coalesce(sum(cost_micros) FILTER (WHERE owner_id IN (${paidOwners})), 0)::text AS paid
      FROM usage_events WHERE occurred_at >= $1 AND occurred_at < $2`, range)).rows[0]!;
    const versions = (aiRow.versions ?? []).filter((v): v is string => typeof v === 'string').sort();
    const ai = { currency: 'USD' as const, costMicros: n(aiRow.cost), events: n(aiRow.events), priceVersions: versions,
      assumed: versions.some((v) => v.toLowerCase().startsWith('assumed')), paidMicros: n(aiRow.paid), freeMicros: n(aiRow.cost) - n(aiRow.paid) };

    const referral = (await client.query<{ currency: string; consumed: string; discount: string; dropped: string }>(`
      SELECT currency, count(*)::text AS consumed, sum(regular_price_minor - offer_price_minor)::text AS discount,
        count(*) FILTER (WHERE standing_dropped)::text AS dropped
      FROM referral_redemptions WHERE state = 'consumed' AND consumed_at >= $1 AND consumed_at < $2 GROUP BY currency ORDER BY currency`, range)).rows
      .map((r) => ({ currency: r.currency, consumed: n(r.consumed), discountMinor: n(r.discount), standingDropped: n(r.dropped) }));

    const subs = (await client.query<{ tier: string; state: string; count: string }>(
      'SELECT tier, state, count(*)::text AS count FROM store_subscriptions GROUP BY tier, state')).rows;
    const count = (state: string, tier?: string) => subs.filter((r) => r.state === state && (!tier || r.tier === tier)).reduce((a, r) => a + n(r.count), 0);
    const entitlements = { active: { pro: count('active', 'pro'), pro_plus: count('active', 'pro_plus') }, grace: count('grace'), canceled: count('canceled'), refunded: count('refunded'), expired: count('expired') };

    // Active = changed a task or used a metered feature in the period. Counts only; no owner leaves the database.
    const accountsRow = (await client.query<{ active: string; paid: string }>(`
      WITH active AS (
        SELECT owner_id FROM tasks WHERE updated_at >= $1 AND updated_at < $2
        UNION SELECT owner_id FROM usage_events WHERE occurred_at >= $1 AND occurred_at < $2)
      SELECT count(*)::text AS active, count(*) FILTER (WHERE owner_id IN (${paidOwners}))::text AS paid FROM active`, range)).rows[0]!;
    const accounts = { active: n(accountsRow.active), activePaid: n(accountsRow.paid), activeFree: n(accountsRow.active) - n(accountsRow.paid) };

    const currencies = [...new Set([...storeFigures.map((s) => s.currency), ...ads.map((a) => a.currency), ...costs.map((c) => c.currency)])].sort();
    const contribution = currencies.map((currency) => {
      const s = storeFigures.find((x) => x.currency === currency);
      const a = ads.find((x) => x.currency === currency);
      const costTotal = costs.filter((c) => c.currency === currency).reduce((sum, c) => sum + c.amountMinor, 0);
      const missing: string[] = [];
      if (s && s.proceedsMinor === null) missing.push('store proceeds for some transactions');
      if (a && !a.allFinalized) missing.push('finalized ad earnings for some days');
      const aiCents = currency === 'USD' ? Math.round(microsToCents(ai.costMicros)) : null;
      const parts = { store_proceeds: s ? s.proceedsMinor : 0, ads_finalized: a ? (a.allFinalized ? a.finalizedMinor : null) : 0, costs: -costTotal, ai_cost: aiCents === null ? null : -aiCents };
      const known = missing.length === 0;
      // AI cost is metered in USD only; in another currency it is shown apart, not subtracted.
      const value = known ? (parts.store_proceeds ?? 0) + (parts.ads_finalized ?? 0) + parts.costs + (parts.ai_cost ?? 0) : null;
      return { currency, known, valueMinor: value, missing, parts };
    });

    const scenarioCurrency = options.scenarioCurrency ?? [...storeFigures].sort((x, y) => y.grossMinor - x.grossMinor)[0]?.currency ?? null;
    let inputs: ScenarioInputs | null = null;
    if (scenarioCurrency) {
      const s = storeFigures.find((x) => x.currency === scenarioCurrency);
      const perTier = (tier: 'pro' | 'pro_plus') => {
        const products = Object.entries(s?.byProduct ?? {}).filter(([key]) => tierOf(key) === tier);
        if (products.length === 0 || products.some(([, p]) => p.proceedsMinor === null)) return null;
        const subscriptions = products.reduce((a, [, p]) => a + p.subscriptions, 0);
        return subscriptions ? products.reduce((a, [, p]) => a + p.proceedsMinor!, 0) / subscriptions : null;
      };
      const activeSubs = entitlements.active.pro + entitlements.active.pro_plus;
      const a = ads.find((x) => x.currency === scenarioCurrency);
      const infra = costs.filter((c) => c.currency === scenarioCurrency && c.category === 'infrastructure').reduce((sum, c) => sum + c.amountMinor, 0);
      const usd = scenarioCurrency === 'USD';
      inputs = {
        currency: scenarioCurrency, activeFree: accounts.activeFree, activePaid: accounts.activePaid,
        paidMix: activeSubs ? { pro: entitlements.active.pro / activeSubs, pro_plus: entitlements.active.pro_plus / activeSubs } : null,
        netPerPaid: { pro: perTier('pro'), pro_plus: perTier('pro_plus') },
        infraPerActive: infra > 0 && accounts.active > 0 ? infra / accounts.active : null,
        aiPerFree: usd ? (accounts.activeFree ? microsToCents(ai.freeMicros) / accounts.activeFree : 0) : null,
        aiPerPaid: usd ? (accounts.activePaid ? microsToCents(ai.paidMicros) / accounts.activePaid : 0) : null,
        adsPerFree: a && a.allFinalized && accounts.activeFree > 0 ? a.finalizedMinor / accounts.activeFree : null,
      };
    }

    return {
      period, store: storeFigures, ads, costs, ai, referral, entitlements, accounts, contribution, scenarioCurrency,
      scenarios: inputs ? scenarios(inputs) : [], maxReferralMargin: inputs ? marginAfterMaxReferral(inputs) : null,
    };
  });
}

const money = (minor: number | null) => (minor === null ? 'unknown' : minor.toLocaleString('en-US'));

/** Markdown for the operator. Amounts are minor units (cents for USD) of the currency in the same row. */
export function renderReport(r: Report): string {
  const out: string[] = [];
  out.push(`# Plan Pal revenue report ${r.period.from}${r.period.to === r.period.from ? '' : ` to ${r.period.to}`} (UTC)`, '');
  out.push('Amounts are in minor units (for example cents) of the currency on the same row. Currencies are never added together.', '');
  out.push('## Store revenue (gross apart from net)', '', '| currency | transactions | refunds | gross paid | refunded | paid after refunds | tax | store fees | proceeds after refunds | with referral offer |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of r.store) out.push(`| ${s.currency} | ${s.transactions} | ${s.refunds} | ${money(s.grossMinor)} | ${money(s.refundedMinor)} | ${money(s.customerNetMinor)} | ${money(s.taxMinor)} | ${money(s.storeFeeMinor)} | ${money(s.proceedsMinor)} | ${s.referralOfferTransactions} |`);
  if (!r.store.length) out.push('| (none imported) | | | | | | | | | |');
  out.push('', '"unknown" means at least one transaction in the store report did not give that figure. Nothing is estimated.', '');
  out.push('## Ad revenue', '', '| currency | days | impressions | clicks | estimated | finalized (realized) | all days finalized |', '|---|---:|---:|---:|---:|---:|---|');
  for (const a of r.ads) out.push(`| ${a.currency} | ${a.days} | ${a.impressions} | ${a.clicks} | ${money(a.estimatedMinor)} | ${money(a.finalizedMinor)} | ${a.allFinalized ? 'yes' : 'no'} |`);
  if (!r.ads.length) out.push('| (none imported) | | | | | | |');
  out.push('', 'Only finalized earnings count as revenue. Estimates are shown for reference.', '');
  out.push('## Costs', '', '| currency | category | amount | bill lines |', '|---|---|---:|---:|');
  for (const c of r.costs) out.push(`| ${c.currency} | ${c.category} | ${money(c.amountMinor)} | ${c.lines} |`);
  out.push(`| USD | ai_provider (metered) | ${money(Math.round(microsToCents(r.ai.costMicros)))} | ${r.ai.events} events |`);
  out.push('', `AI cost is metered usage priced by price version(s) ${r.ai.priceVersions.join(', ') || '(none)'}${r.ai.assumed ? ': ASSUMED prices, not an invoice' : ''}.`, '');
  out.push('## Referral discounts given', '', '| currency | offers redeemed | discount given | referrer standing dropped after reservation |', '|---|---:|---:|---:|');
  for (const f of r.referral) out.push(`| ${f.currency} | ${f.consumed} | ${money(f.discountMinor)} | ${f.standingDropped} |`);
  if (!r.referral.length) out.push('| (none) | | | |');
  out.push('', '## Subscriptions now and active accounts in the period', '');
  out.push(`Active subscriptions: Pro ${r.entitlements.active.pro}, Pro Plus ${r.entitlements.active.pro_plus}. Grace ${r.entitlements.grace}, canceled ${r.entitlements.canceled}, refunded ${r.entitlements.refunded}, expired ${r.entitlements.expired}.`);
  out.push(`Active accounts: ${r.accounts.active} (paid ${r.accounts.activePaid}, Free ${r.accounts.activeFree}). Active means a task changed or a metered feature was used.`, '');
  out.push('## Contribution', '', '| currency | store proceeds | finalized ads | bills | AI (USD only) | contribution |', '|---|---:|---:|---:|---:|---:|');
  for (const c of r.contribution) out.push(`| ${c.currency} | ${money(c.parts.store_proceeds ?? null)} | ${money(c.parts.ads_finalized ?? null)} | ${money(c.parts.costs ?? null)} | ${c.parts.ai_cost === null ? 'not in this currency' : money(c.parts.ai_cost ?? null)} | ${c.known ? money(c.valueMinor) : `unknown: missing ${c.missing.join('; ')}`} |`);
  out.push('', `## Scenarios (${r.scenarioCurrency ?? 'no store revenue imported'})`, '');
  if (r.scenarioCurrency) {
    out.push('Same active accounts, measured per-account proceeds, bills and AI cost. A scenario is "unknown" when a measured input is missing; no default is used.', '', '| scenario | Free | paid | contribution |', '|---|---:|---:|---|');
    for (const s of r.scenarios) out.push(s.known ? `| ${s.name} | ${s.activeFree} | ${s.activePaid} | ${money(s.contributionMinor)} |` : `| ${s.name} | | | unknown: missing ${s.missing.join('; ')} |`);
    if (r.maxReferralMargin) out.push('', `Contribution of one paid account at the largest referral discount (${MAX_REFERRAL_PERCENT}%): Pro ${money(r.maxReferralMargin.pro)}, Pro Plus ${money(r.maxReferralMargin.pro_plus)}.`);
  }
  out.push('');
  return out.join('\n');
}
