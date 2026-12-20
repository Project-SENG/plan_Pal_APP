import {
  formatAmount,
  outOfCredits,
  packsForDevice,
  parsePurchaseResult,
  parseWallet,
  purchaseRequest,
  topUpAccess,
  type Pack,
} from '../model';

const wallet = {
  balances: { ai_job: 3, audio_second: 120 },
  entries: [{ kind: 'grant', unit: 'ai_job', units: 5, at: '2025-01-02T00:00:00Z' }],
};

const pack = (over: Partial<Pack>): Pack => ({ id: 'ios.small', platform: 'apple', unit: 'ai_job', amount: 10, ...over });

describe('parseWallet', () => {
  it('accepts the PR #93 wallet shape', () => {
    expect(parseWallet(wallet)).toEqual(wallet);
  });

  it('rejects a balance that is not a whole non-negative count', () => {
    expect(parseWallet({ ...wallet, balances: { ai_job: -1, audio_second: 0 } })).toBeNull();
    expect(parseWallet({ ...wallet, balances: { ai_job: 1.5, audio_second: 0 } })).toBeNull();
  });

  it('rejects an entry with an unknown kind', () => {
    expect(parseWallet({ ...wallet, entries: [{ kind: 'gift', unit: 'ai_job', units: 1, at: 'x' }] })).toBeNull();
  });
});

describe('parsePurchaseResult', () => {
  it('reads granted and on_device, and returns the server wallet', () => {
    expect(parsePurchaseResult({ outcome: 'granted', store_finish: 'on_device', wallet })).toEqual({
      outcome: 'granted',
      store_finish: 'on_device',
      wallet,
    });
  });

  it('returns null when the wallet is missing, so no balance is invented', () => {
    expect(parsePurchaseResult({ outcome: 'granted', store_finish: 'done' })).toBeNull();
  });
});

describe('formatAmount', () => {
  it('shows seconds under a minute, so 59 seconds never reads as 0 minutes', () => {
    expect(formatAmount('audio_second', 59, 'en-US')).toBe('59 seconds');
  });

  it('rounds voice time down to whole minutes', () => {
    expect(formatAmount('audio_second', 150, 'en-US')).toBe('2 min');
  });
});

describe('topUpAccess', () => {
  const open = { device: 'apple' as const, hasProvider: true, packCount: 1, purchasePending: false };

  it('is open on a store device with a provider and packs', () => {
    expect(topUpAccess(open)).toEqual({ open: true });
  });

  it('gives the reason it is closed, in order', () => {
    expect(topUpAccess({ ...open, device: null })).toEqual({ open: false, reason: 'no_store' });
    expect(topUpAccess({ ...open, hasProvider: false })).toEqual({ open: false, reason: 'no_provider' });
    expect(topUpAccess({ ...open, packCount: 0 })).toEqual({ open: false, reason: 'no_packs' });
    expect(topUpAccess({ ...open, purchasePending: true })).toEqual({ open: false, reason: 'purchase_pending' });
  });
});

describe('packsForDevice and purchaseRequest', () => {
  it('never offers a pack from another store', () => {
    const packs = [pack({ id: 'a', platform: 'apple' }), pack({ id: 'g', platform: 'google' })];
    expect(packsForDevice(packs, 'google').map((p) => p.id)).toEqual(['g']);
  });

  it('does not pick a pack unless the person chose one', () => {
    const packs = [pack({ id: 'a' })];
    expect(purchaseRequest(packs, null, { open: true })).toBeNull();
    expect(purchaseRequest(packs, 'a', { open: true })?.id).toBe('a');
  });
});

describe('outOfCredits', () => {
  it('is true only when both units are zero', () => {
    expect(outOfCredits({ ai_job: 0, audio_second: 0 })).toBe(true);
    expect(outOfCredits({ ai_job: 0, audio_second: 1 })).toBe(false);
  });
});
