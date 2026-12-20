import { FIXTURE_FREE, FIXTURE_PACKS, FIXTURE_PRO_YEARLY } from '../fixtures';
import {
  applyPurchase,
  attemptAiRequest,
  available,
  buildBalances,
  formatAmount,
  packsForDevice,
  planRemaining,
  purchaseRequest,
  showAds,
  topUpAccess,
  type Meter,
  type UsageSnapshot,
} from '../model';

const OPEN = { open: true } as const;
const CLOSED = { open: false, reason: 'no_store' } as const;

const withMeter = (meter: Partial<Meter>, base: UsageSnapshot = FIXTURE_PRO_YEARLY): UsageSnapshot => ({
  ...base,
  meters: { ...base.meters, ai_job: { ...base.meters.ai_job, ...meter } },
});

describe('attemptAiRequest', () => {
  it('keeps a blocked draft exactly as typed, including spaces', () => {
    const draft = '  my long prompt \n';
    const attempt = attemptAiRequest(draft, 'ai_job', FIXTURE_FREE, CLOSED);
    expect(attempt.status).toBe('blocked');
    expect(attempt.draft).toBe(draft);
  });

  it('clears the draft only when the request is sent', () => {
    const attempt = attemptAiRequest('hello', 'ai_job', FIXTURE_PRO_YEARLY, OPEN);
    expect(attempt).toMatchObject({ status: 'sent', draft: '' });
  });

  it('keeps the draft when it is empty', () => {
    expect(attemptAiRequest('   ', 'ai_job', FIXTURE_PRO_YEARLY, OPEN)).toMatchObject({ status: 'empty', draft: '   ' });
  });

  it('offers continue-without-AI only on the Free tier', () => {
    expect(attemptAiRequest('x', 'ai_job', FIXTURE_FREE, OPEN)).toMatchObject({ canContinueManually: true });
    const paid = withMeter({ used: 300 });
    expect(attemptAiRequest('x', 'ai_job', paid, OPEN)).toMatchObject({ status: 'blocked', canContinueManually: false });
  });

  it('offers a top-up only when the purchase route is open', () => {
    const paid = withMeter({ used: 300 });
    expect(attemptAiRequest('x', 'ai_job', paid, OPEN)).toMatchObject({ canTopUp: true });
    expect(attemptAiRequest('x', 'ai_job', paid, CLOSED)).toMatchObject({ canTopUp: false });
  });
});

const packById = (id: string) => {
  const pack = FIXTURE_PACKS.find((candidate) => candidate.id === id);
  if (!pack) throw new Error(`missing fixture pack ${id}`);
  return pack;
};

describe('packsForDevice', () => {
  it('offers only the packs of the device store, and none without a store', () => {
    expect(packsForDevice(FIXTURE_PACKS, 'apple').map((pack) => pack.id)).toEqual(['apple:planpal.topup.ai50']);
    expect(packsForDevice(FIXTURE_PACKS, 'google').map((pack) => pack.id)).toEqual(['google:planpal.topup.voice600']);
    expect(packsForDevice(FIXTURE_PACKS, null)).toEqual([]);
  });
});

describe('applyPurchase', () => {
  const pack = packById('apple:planpal.topup.ai50');
  const wallet = { ai_job: 5, audio_second: 0 };

  it('adds exactly the pack amount to the matching unit on success', () => {
    expect(applyPurchase(wallet, pack, 'succeeded').wallet).toEqual({ ai_job: 55, audio_second: 0 });
  });

  it.each(['cancelled', 'pending', 'failed', 'refunded'] as const)('adds nothing when the outcome is %s', (outcome) => {
    const result = applyPurchase(wallet, pack, outcome);
    expect(result.wallet).toBe(wallet);
    expect(result.message).not.toBe('');
  });
});

describe('topUpAccess and purchaseRequest', () => {
  it('closes the route for each blocking reason, in order', () => {
    expect(topUpAccess({ device: null, purchasePending: false })).toEqual({ open: false, reason: 'no_store' });
    expect(topUpAccess({ device: 'apple', purchasePending: true })).toEqual({ open: false, reason: 'purchase_pending' });
  });

  it('opens on a store device with no wallet switch, even with an empty wallet', () => {
    expect(topUpAccess({ device: 'google', purchasePending: false })).toEqual({ open: true });
  });

  it('returns nothing without confirmation, with a closed route, or for an unknown pack', () => {
    const apple = packsForDevice(FIXTURE_PACKS, 'apple');
    expect(purchaseRequest(apple, 'apple:planpal.topup.ai50', false, OPEN)).toBeNull();
    expect(purchaseRequest(apple, 'apple:planpal.topup.ai50', true, CLOSED)).toBeNull();
    expect(purchaseRequest(apple, 'missing', true, OPEN)).toBeNull();
    expect(purchaseRequest(apple, null, true, OPEN)).toBeNull();
    expect(purchaseRequest(apple, 'apple:planpal.topup.ai50', true, OPEN)).toEqual(packById('apple:planpal.topup.ai50'));
  });
});

describe('balances and ads', () => {
  it('caps what is left by the daily limit', () => {
    const meter = { used: 100, limit: 300, dailyUsed: 35, dailyCap: 40 };
    expect(planRemaining(meter)).toBe(5);
  });

  it('counts purchased credits on top of the plan room', () => {
    const snapshot = { ...FIXTURE_PRO_YEARLY, wallet: { ai_job: 7, audio_second: 0 } };
    // Plan room is 180 monthly but only 30 today (cap 40, used 10); purchased credits add 7.
    expect(available(snapshot, 'ai_job')).toBe(37);
  });

  it('does not change ads when credits are bought', () => {
    expect(showAds({ ...FIXTURE_FREE, wallet: { ai_job: 50, audio_second: 0 } })).toBe(true);
    expect(showAds(FIXTURE_PRO_YEARLY)).toBe(false);
  });

  it('explains a yearly reset and an unknown reset date', () => {
    const [yearly] = buildBalances(FIXTURE_PRO_YEARLY, 'en-GB');
    expect(yearly?.resetText).toContain('shared across the year');
    const [free] = buildBalances(FIXTURE_FREE, 'en-GB');
    expect(free?.resetText).toBe('Reset date not available yet');
  });
});

describe('formatAmount', () => {
  it('uses the locale separator for thousands', () => {
    expect(formatAmount('ai_job', 1500, 'en-GB')).toBe('1,500 AI requests');
    expect(formatAmount('ai_job', 1500, 'de-DE')).toBe('1.500 AI requests');
  });

  it('shows voice time in whole minutes', () => {
    expect(formatAmount('audio_second', 1800, 'en-GB')).toBe('30 min');
  });
});
