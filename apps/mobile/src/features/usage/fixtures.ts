/**
 * DC-068: local fixtures for the usage and top-up screens. They are not account data. Pack prices are null on purpose:
 * the screen shows "Price shown in the store" until the real store price is passed in.
 */
import type { Pack, UsageSnapshot } from './model';

export const FIXTURE_PRO_YEARLY: UsageSnapshot = {
  tier: 'pro',
  adFree: true,
  billingPeriod: 'year',
  resetAt: '2027-01-18T00:00:00Z',
  meters: {
    ai_job: { used: 120, limit: 300, dailyUsed: 10, dailyCap: 40 },
    audio_second: { used: 1_800, limit: 3_600, dailyUsed: 0, dailyCap: null },
  },
  wallet: { ai_job: 0, audio_second: 0 },
};

export const FIXTURE_FREE: UsageSnapshot = {
  tier: 'free',
  adFree: false,
  billingPeriod: null,
  resetAt: null,
  meters: {
    ai_job: { used: 0, limit: 0, dailyUsed: 0, dailyCap: null },
    audio_second: { used: 0, limit: 0, dailyUsed: 0, dailyCap: null },
  },
  wallet: { ai_job: 0, audio_second: 0 },
};

/**
 * Example packs in the STORE_TOPUPS format from docs/runbooks/topup-wallet.md (PR #93). The product ids and pack sizes
 * are placeholders until the owner approves the real catalogue (DC-055). Prices come from the store, so they are null here.
 */
export const FIXTURE_PACKS: readonly Pack[] = [
  { id: 'apple:planpal.topup.ai50', platform: 'apple', unit: 'ai_job', amount: 50, priceText: null },
  { id: 'google:planpal.topup.voice600', platform: 'google', unit: 'audio_second', amount: 600, priceText: null },
];
