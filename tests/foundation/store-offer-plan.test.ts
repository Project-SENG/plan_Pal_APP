import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildOfferMatrix, configPath, outputPath } from '../../scripts/billing/dc055-offer-matrix.mjs';

type Plan = {
  status: string;
  subscriptionProducts: { productKey: string; billingPeriod: string; referencePriceMinor: number; appleProductId: string | null; googleSubscriptionId: string | null }[];
  referralPolicy: { discountPercentByTier: number[]; eligibleFriendCounts: number[]; capPercent: number; subscriptionProducts: string[] };
  guardrails: string[];
};
const plan = JSON.parse(readFileSync(configPath, 'utf8')) as Plan;

describe('DC-055 store offer plan (proposal only)', () => {
  it('keeps the approved monthly and annual prices', () => {
    const prices = Object.fromEntries(plan.subscriptionProducts.map(p => [p.productKey, p.referencePriceMinor]));
    expect(prices).toEqual({ pro_monthly: 1499, pro_plus_monthly: 2999, pro_annual: 13999, pro_plus_annual: 27999 });
  });

  it('follows 10 + 2 * (n - 1) with a 30 percent cap', () => {
    const { discountPercentByTier, eligibleFriendCounts, capPercent } = plan.referralPolicy;
    expect(capPercent).toBe(30);
    expect(discountPercentByTier).toEqual(eligibleFriendCounts.map(n => Math.min(30, 10 + 2 * (n - 1))));
  });

  it('does not apply the referral rule to annual products', () => {
    expect(plan.referralPolicy.subscriptionProducts).toEqual(['pro_monthly', 'pro_plus_monthly']);
  });

  it('holds no real store identifier and claims no store configuration', () => {
    expect(plan.status).toBe('proposed_not_store_configured');
    for (const product of plan.subscriptionProducts) {
      expect(product.appleProductId).toBeNull();
      expect(product.googleSubscriptionId).toBeNull();
    }
  });

  it('warns that automatic renewal application is unverified', () => {
    expect(plan.guardrails.join(' ')).toMatch(/automatically to the next renewal until that is verified/);
  });

  it('matches the CSV on disk, and every referral row is blocked or a control', () => {
    const csv = buildOfferMatrix(plan);
    expect(readFileSync(outputPath, 'utf8')).toBe(csv);
    const rows = csv.trim().split('\n').slice(1);
    expect(rows).toHaveLength(192);
    const statuses = new Set(rows.map(row => row.split(',').at(-1)));
    expect([...statuses].sort()).toEqual(['"BLOCKED_NO_SANDBOX_EVIDENCE"', '"CONTROL_STANDARD_PRICE_NOT_A_REFERRAL_OFFER"']);
    expect(csv).not.toMatch(/annual/);
  });

  it('rejects a plan that gains a store ID or a wrong annual price', () => {
    const withId = structuredClone(plan);
    withId.subscriptionProducts[0]!.appleProductId = 'real.id';
    expect(() => buildOfferMatrix(withId)).toThrow(/store IDs/);
    const wrongPrice = structuredClone(plan);
    wrongPrice.subscriptionProducts.find(p => p.productKey === 'pro_annual')!.referencePriceMinor = 12999;
    expect(() => buildOfferMatrix(wrongPrice)).toThrow(/139\.99/);
  });
});
