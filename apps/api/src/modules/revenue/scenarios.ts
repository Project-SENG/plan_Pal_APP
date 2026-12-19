/**
 * DC-063 sensitivity scenarios. Pure functions over numbers that the report measured. There is no default fee, eCPM,
 * conversion rate or price anywhere: a missing input makes the scenario "unknown" and names what is missing.
 * Amounts are minor units of one currency; AI cost is added only when it is in that same currency (no exchange rate is assumed).
 */
import { REFERRAL_CAP_PERCENT } from '../referral/policy.js';

/** The largest referral discount (DC-059 cap). */
export const MAX_REFERRAL_PERCENT = REFERRAL_CAP_PERCENT;

export type ScenarioInputs = Readonly<{
  currency: string;
  /** Accounts active in the period (changed something), split by paid plan at the end of the period. */
  activeFree: number;
  activePaid: number;
  /** Share of paid accounts on each plan (0..1, sums to 1), from active subscriptions. Null when there are none. */
  paidMix: Readonly<{ pro: number; pro_plus: number }> | null;
  /** Average store proceeds (net of store fee and tax) per paid account in the period, by plan. Null when not reported. */
  netPerPaid: Readonly<{ pro: number | null; pro_plus: number | null }>;
  /** Infrastructure bills for the period divided by all active accounts. Null when no bill was imported. */
  infraPerActive: number | null;
  /** Metered AI cost per active account by plan, in this currency. Null when AI cost is in another currency. */
  aiPerFree: number | null;
  aiPerPaid: number | null;
  /** Finalized (realized) ad earnings per active Free account. Null when any day is not finalized. */
  adsPerFree: number | null;
}>;

export type Scenario = Readonly<
  | { name: string; known: true; activeFree: number; activePaid: number; contributionMinor: number; parts: Readonly<Record<string, number>> }
  | { name: string; known: false; missing: readonly string[] }
>;

function blendedNet(i: ScenarioInputs, discountPercent: number): { value: number | null; missing: string[] } {
  if (!i.paidMix) return { value: null, missing: ['paid plan mix (no active subscription)'] };
  const missing: string[] = [];
  let value = 0;
  for (const tier of ['pro', 'pro_plus'] as const) {
    if (i.paidMix[tier] === 0) continue;
    const net = i.netPerPaid[tier];
    if (net === null) { missing.push(`store proceeds for ${tier}`); continue; }
    // Store commission and tax are a share of the price, so a discount reduces proceeds in proportion.
    value += i.paidMix[tier] * net * (1 - discountPercent / 100);
  }
  return missing.length ? { value: null, missing } : { value, missing };
}

function run(name: string, i: ScenarioInputs, free: number, paid: number, options: { ads: boolean; discount: number }): Scenario {
  const missing: string[] = [];
  const net = blendedNet(i, options.discount);
  missing.push(...net.missing);
  if (i.infraPerActive === null) missing.push('infrastructure cost (no bill imported for the period)');
  if (i.aiPerFree === null || i.aiPerPaid === null) missing.push(`AI cost in ${i.currency}`);
  if (options.ads && i.adsPerFree === null) missing.push('finalized ad earnings');
  if (missing.length) return { name, known: false, missing: [...new Set(missing)] };
  const parts = {
    store_net: Math.round(paid * net.value!),
    ads_realized: options.ads ? Math.round(free * i.adsPerFree!) : 0,
    infrastructure: -Math.round((free + paid) * i.infraPerActive!),
    ai_free: -Math.round(free * i.aiPerFree!),
    ai_paid: -Math.round(paid * i.aiPerPaid!),
  };
  return { name, known: true, activeFree: free, activePaid: paid, contributionMinor: Object.values(parts).reduce((a, b) => a + b, 0), parts };
}

/**
 * The required scenarios: actual, 1% conversion, zero ads, every paid month at the largest referral discount, and all three
 * downsides together. Conversion keeps the same number of active accounts and moves them between Free and paid.
 */
export function scenarios(i: ScenarioInputs): Scenario[] {
  const total = i.activeFree + i.activePaid;
  const onePercentPaid = Math.round(total * 0.01);
  return [
    run('actual', i, i.activeFree, i.activePaid, { ads: true, discount: 0 }),
    run('conversion_1_percent', i, total - onePercentPaid, onePercentPaid, { ads: true, discount: 0 }),
    run('zero_ads', i, i.activeFree, i.activePaid, { ads: false, discount: 0 }),
    run(`max_referral_${MAX_REFERRAL_PERCENT}_percent`, i, i.activeFree, i.activePaid, { ads: true, discount: MAX_REFERRAL_PERCENT }),
    run('worst_case', i, total - onePercentPaid, onePercentPaid, { ads: false, discount: MAX_REFERRAL_PERCENT }),
  ];
}

/** Contribution of one paid account per plan after the largest referral discount: proceeds minus its AI and infrastructure share. */
export function marginAfterMaxReferral(i: ScenarioInputs): Readonly<Record<'pro' | 'pro_plus', number | null>> {
  const one = (tier: 'pro' | 'pro_plus') => {
    const net = i.netPerPaid[tier];
    if (net === null || i.infraPerActive === null || i.aiPerPaid === null) return null;
    return Math.round(net * (1 - MAX_REFERRAL_PERCENT / 100) - i.aiPerPaid - i.infraPerActive);
  };
  return { pro: one('pro'), pro_plus: one('pro_plus') };
}
