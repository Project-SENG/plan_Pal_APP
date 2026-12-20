/**
 * DC-057: the pure rules of the subscription screen. No React, no network, no store SDK.
 *
 * Prices shown to a person come only from the store (`priceText`). This file never builds a price from the USD
 * reference prices of DC-055, so a localized price can never be misread or invented. A saving is shown only when
 * the store reported both prices as numbers in the same currency.
 */
export type Tier = 'pro' | 'pro_plus';
export type Platform = 'apple' | 'google';
export type Capability = 'ai' | 'voice' | 'ad_free';
export type ProductKey = 'pro_monthly' | 'pro_annual' | 'pro_plus_monthly' | 'pro_plus_annual';
export type Period = 'month' | 'year';

export const PRODUCT_KEYS: readonly ProductKey[] = ['pro_monthly', 'pro_annual', 'pro_plus_monthly', 'pro_plus_annual'];
export const PRODUCT_INFO: Readonly<Record<ProductKey, { tier: Tier; period: Period }>> = {
  pro_monthly: { tier: 'pro', period: 'month' },
  pro_annual: { tier: 'pro', period: 'year' },
  pro_plus_monthly: { tier: 'pro_plus', period: 'month' },
  pro_plus_annual: { tier: 'pro_plus', period: 'year' },
};
export const TIER_NAME: Readonly<Record<Tier, string>> = { pro: 'Pro', pro_plus: 'Pro Plus' };

/** What the store says about one product, in the person's own currency and language. */
export type StoreProduct = Readonly<{
  productKey: ProductKey;
  productId: string;
  /** Localized, ready to show, for example "€13,99". Never computed here. */
  priceText: string;
  /** The price in millionths of the currency unit, when the store gives it. Used only to compare, never shown. */
  priceMicros: number | null;
  currency: string | null;
  /** Localized introductory or promotional offer text from the store, when the store reports one. */
  offerText: string | null;
}>;

/** The server's view of the account (GET /api/v1/entitlements, DC-056). */
export type Entitlement = Readonly<{
  tier: 'free' | Tier;
  entitlements: readonly Capability[];
  state: 'none' | 'pending' | 'active' | 'grace' | 'canceled' | 'refunded' | 'expired';
  access_until: string | null;
  auto_renew: boolean;
  store: Platform | null;
  /** DC-066: how the granting subscription bills, when the server says. Informational. */
  billing_period?: 'monthly' | 'annual' | null;
  account_binding_token: string;
  deletion_notice: string | null;
  checked_at: string;
}>;

export const BENEFITS: Readonly<Record<Capability, string>> = {
  ai: 'Type a request in plain words and let AI draft the change for you to review.',
  voice: 'Speak a task instead of typing it.',
  ad_free: 'No ads.',
};

/** Always shown: the free core never needs a subscription. */
export const FREE_CORE =
  'Free keeps everything you need every day: add, edit and finish tasks, sync across your devices, and get an automatic plan from the built-in scheduler.';
export const DATA_KEPT =
  'If a subscription ends, you go back to Free. Your tasks, plans and schedule stay exactly as they are.';

export type ScreenKind =
  | 'free' // no paid access: may choose to buy
  | 'subscribed' // paid access here or on another device of the same account
  | 'pending' // a purchase is waiting for the store
  | 'billing_issue' // renewal payment failed, access continues for a while
  | 'ended'; // was paid, no longer: back on Free with data kept

export function screenKind(entitlement: Entitlement): ScreenKind {
  if (entitlement.tier !== 'free' && (entitlement.state === 'active' || entitlement.state === 'canceled')) return 'subscribed';
  if (entitlement.tier !== 'free' && entitlement.state === 'grace') return 'billing_issue';
  if (entitlement.state === 'pending') return 'pending';
  if (entitlement.state === 'expired' || entitlement.state === 'refunded') return 'ended';
  return 'free';
}

/**
 * DC-066: may this device ask an ad network for an ad? Only for an account the server verified as Free, and never
 * while the entitlement is unknown (loading, failed, signed out). Pro and Pro Plus hold `ad_free`, so both request zero ads.
 * This mirrors the server rule (mayRequestAds in the API) and is the single check any ad placement must call.
 */
export const mayRequestAds = (entitlement: Entitlement | null | undefined): boolean =>
  !!entitlement && entitlement.tier === 'free' && !entitlement.entitlements.includes('ad_free');

/** "Pro", "Pro Plus", with the billing period when the server reports one: "Pro Plus (yearly)". */
export function planLabel(entitlement: Pick<Entitlement, 'tier' | 'billing_period'>): string {
  const name = entitlement.tier === 'pro_plus' ? TIER_NAME.pro_plus : TIER_NAME.pro;
  return entitlement.billing_period === 'annual' ? `${name} (yearly)` : entitlement.billing_period === 'monthly' ? `${name} (monthly)` : name;
}

/** A person who already has paid access, or a purchase in progress, is never shown a buy button. */
export const canBuy = (entitlement: Entitlement): boolean => {
  const kind = screenKind(entitlement);
  return kind === 'free' || kind === 'ended';
};

export function storeLabel(store: Platform | null): string {
  return store === 'apple' ? 'the App Store' : store === 'google' ? 'Google Play' : 'the store';
}

/** Where a person manages or cancels a subscription. Cancelling is always done in the store. */
export const MANAGE_URL: Readonly<Record<Platform, string>> = {
  apple: 'https://apps.apple.com/account/subscriptions',
  google: 'https://play.google.com/store/account/subscriptions',
};

/** The store whose subscription this device can buy from or manage. */
export const deviceStore = (os: string): Platform | null => (os === 'ios' ? 'apple' : os === 'android' ? 'google' : null);

/** One sentence about a subscription made on the other kind of device. Null when this device is the same store. */
export function otherStoreNotice(entitlement: Entitlement, device: Platform | null): string | null {
  if (!entitlement.store || !device || entitlement.store === device) return null;
  if (screenKind(entitlement) !== 'subscribed' && screenKind(entitlement) !== 'billing_issue') return null;
  return `Your subscription was bought through ${storeLabel(entitlement.store)}. It works on all your devices. To change or cancel it, use ${storeLabel(entitlement.store)}.`;
}

/** Renewal terms in plain words, for the product the person is looking at. */
export function renewalTerms(period: Period, platform: Platform | null): string {
  const every = period === 'month' ? 'month' : 'year';
  const where = platform === 'apple' ? 'your Apple ID subscriptions' : platform === 'google' ? 'Google Play subscriptions' : 'your store subscriptions';
  return `Renews automatically every ${every} until you cancel. Payment is charged to your store account. You can cancel any time in ${where}; cancel at least 24 hours before the renewal date to avoid the next charge.`;
}

export type Plan = Readonly<{
  tier: Tier;
  name: string;
  month: StoreProduct | null;
  year: StoreProduct | null;
  /** Whole percent saved by paying yearly, or null when it cannot be stated truthfully. */
  yearlySavingPercent: number | null;
  /** What this tier gives beyond Pro, in plain words. Null for Pro. */
  difference: string | null;
}>;

/** Percent saved by the yearly price against twelve monthly prices. Only for two prices in the same currency. */
export function yearlySaving(month: StoreProduct | null, year: StoreProduct | null): number | null {
  if (!month || !year || month.priceMicros === null || year.priceMicros === null) return null;
  if (!month.currency || month.currency !== year.currency || month.priceMicros <= 0) return null;
  const percent = Math.round((1 - year.priceMicros / (12 * month.priceMicros)) * 100);
  return percent >= 1 && percent <= 90 ? percent : null;
}

/**
 * Pro and Pro Plus, each with the products the store really returned. A tier with no product is left out.
 * Both tiers unlock the same features (DC-056) and differ only in their limits, so Pro Plus is offered only when
 * `proPlusLimits` says in plain words what the higher price buys. Without it, a buyer would see two plans with the
 * same benefits and different prices.
 */
export function buildPlans(products: readonly StoreProduct[], proPlusLimits: string | null = null): Plan[] {
  const find = (key: ProductKey) => products.find((product) => product.productKey === key) ?? null;
  return (['pro', 'pro_plus'] as const)
    .filter((tier) => tier === 'pro' || proPlusLimits !== null)
    .map((tier) => {
      const month = find(tier === 'pro' ? 'pro_monthly' : 'pro_plus_monthly');
      const year = find(tier === 'pro' ? 'pro_annual' : 'pro_plus_annual');
      const difference = tier === 'pro_plus' ? `Everything in Pro, with higher limits: ${proPlusLimits}` : null;
      return { tier, name: TIER_NAME[tier], month, year, yearlySavingPercent: yearlySaving(month, year), difference };
    })
    .filter((plan) => plan.month !== null || plan.year !== null);
}

/** `PLAN_PAL_PRO_PLUS_LIMITS`: one short sentence, for example "500 AI requests and 120 voice minutes a month". */
export function parseTierNote(text: string | null | undefined): string | null {
  const note = (text ?? '').trim().replace(/\s+/g, ' ');
  return note.length >= 3 && note.length <= 160 ? note : null;
}

/** A product may be bought only from a plan the screen shows. */
export const offeredKey = (plans: readonly Plan[], key: ProductKey): boolean =>
  plans.some((plan) => (PRODUCT_INFO[key].period === 'month' ? plan.month : plan.year)?.productKey === key);

/** `PLAN_PAL_STORE_PRODUCTS`: `pro_monthly=<id>,pro_annual=<id>,...`. Unknown keys and bad ids are ignored. */
export function parseProductIds(text: string | null | undefined): Partial<Record<ProductKey, string>> {
  const ids: Partial<Record<ProductKey, string>> = {};
  for (const part of (text ?? '').split(',')) {
    const [key, id] = part.split('=').map((piece) => piece.trim());
    if (key && id && (PRODUCT_KEYS as readonly string[]).includes(key) && /^[A-Za-z0-9._:-]{1,150}$/.test(id)) ids[key as ProductKey] = id;
  }
  return ids;
}

/** Strict check of the server answer, so a wrong shape never reaches the screen. */
export function parseEntitlement(value: unknown): Entitlement | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const states = ['none', 'pending', 'active', 'grace', 'canceled', 'refunded', 'expired'];
  const caps = ['ai', 'voice', 'ad_free'];
  if (!(v['tier'] === 'free' || v['tier'] === 'pro' || v['tier'] === 'pro_plus')) return null;
  if (typeof v['state'] !== 'string' || !states.includes(v['state'])) return null;
  if (!Array.isArray(v['entitlements']) || !v['entitlements'].every((item) => typeof item === 'string' && caps.includes(item))) return null;
  if (typeof v['account_binding_token'] !== 'string' || v['account_binding_token'].length < 8) return null;
  if (v['store'] !== null && v['store'] !== 'apple' && v['store'] !== 'google') return null;
  return {
    tier: v['tier'], state: v['state'] as Entitlement['state'], entitlements: v['entitlements'] as Capability[],
    access_until: typeof v['access_until'] === 'string' ? v['access_until'] : null,
    auto_renew: v['auto_renew'] === true, store: v['store'],
    ...(v['billing_period'] === 'monthly' || v['billing_period'] === 'annual' || v['billing_period'] === null ? { billing_period: v['billing_period'] } : {}),
    account_binding_token: v['account_binding_token'],
    deletion_notice: typeof v['deletion_notice'] === 'string' ? v['deletion_notice'] : null,
    checked_at: typeof v['checked_at'] === 'string' ? v['checked_at'] : '',
  };
}
