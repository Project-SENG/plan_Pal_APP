import { ConfigurationError } from '../../config.js';
import { BILLING_PERIODS, PLATFORMS, type BillingPeriod, type Platform, type Tier } from './lifecycle.js';
import { productKey, type ProductMap, type ProductPeriods } from './service.js';

const TIERS: readonly Tier[] = ['pro', 'pro_plus'];

/** DC-056 server setting: entitlements are checked for paid features only when ENTITLEMENTS_ENABLED=true. */
export function entitlementsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = (env.ENTITLEMENTS_ENABLED ?? '').trim().toLowerCase();
  if (value === '' || value === 'false') return false;
  if (value !== 'true') throw new ConfigurationError(['ENTITLEMENTS_ENABLED']);
  return true;
}

/**
 * STORE_PRODUCTS: comma-separated `platform:product_id=tier`, for example
 * `apple:planpal.pro.monthly=pro,google:planpal.pro.monthly=pro`. A product that is not listed grants nothing.
 * DC-066: an entry may name its billing period after a slash: `apple:planpal.pro-plus.annual=pro_plus/annual`. Without
 * one the product is read as monthly (see readProductPeriods), so an annual product MUST say `/annual`.
 * The product ids come from the owner's store configuration (DC-055 blocks on them); none is built in.
 * A bad entry stops startup and names the variable only, never the value.
 */
export function readProductMap(env: Readonly<Record<string, string | undefined>>): ProductMap {
  const map = new Map<string, Tier>();
  const raw = (env.STORE_PRODUCTS ?? '').trim();
  if (!raw) return map;
  for (const entry of raw.split(',').map((item) => item.trim()).filter(Boolean)) {
    const match = /^(apple|google):([A-Za-z0-9._:-]{1,150})=(pro|pro_plus)(?:\/(monthly|annual))?$/.exec(entry);
    if (!match || !PLATFORMS.includes(match[1] as Platform) || !TIERS.includes(match[3] as Tier)) throw new ConfigurationError(['STORE_PRODUCTS']);
    map.set(productKey(match[1] as Platform, match[2]!), match[3] as Tier);
  }
  return map;
}

/**
 * DC-066: the billing period of each listed product, from the same STORE_PRODUCTS entries. A product with no `/period`
 * is monthly. The period decides only where the monthly allowance windows start; the tier decides what is granted.
 */
export function readProductPeriods(env: Readonly<Record<string, string | undefined>>): ProductPeriods {
  const map = new Map<string, BillingPeriod>();
  readProductMap(env); // the same validation, and the same startup error that names only the variable
  for (const entry of (env.STORE_PRODUCTS ?? '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const match = /^(apple|google):([A-Za-z0-9._:-]{1,150})=(?:pro|pro_plus)(?:\/(monthly|annual))?$/.exec(entry)!;
    const period = (match[3] ?? 'monthly') as BillingPeriod;
    if (!BILLING_PERIODS.includes(period)) throw new ConfigurationError(['STORE_PRODUCTS']);
    map.set(productKey(match[1] as Platform, match[2]!), period);
  }
  return map;
}

/**
 * DC-066: which of the four approved products (Pro and Pro Plus, monthly and annual) a platform has no product id for.
 * An empty list means the catalog covers both paid tiers and both billing periods on that platform. Names only.
 */
export function catalogGaps(products: ProductMap, periods: ProductPeriods, platform: Platform): string[] {
  const have = new Set<string>();
  for (const [key, tier] of products) if (key.startsWith(`${platform}:`)) have.add(`${tier}/${periods.get(key) ?? 'monthly'}`);
  return (['pro', 'pro_plus'] as const).flatMap((tier) => BILLING_PERIODS.map((period) => `${tier}/${period}`)).filter((combo) => !have.has(combo));
}

/**
 * The signed TEST store adapter accepts any proof signed with one shared secret, so it must never run where real
 * users pay. It is allowed only when PLANPAL_ENV is explicitly `local` or `test` and NODE_ENV is not `production`.
 * An unset or any other environment name (staging, production, a typo) refuses: fail closed. Names the variable only.
 */
export function assertTestAdapterAllowed(env: Readonly<Record<string, string | undefined>>): void {
  const name = (env.PLANPAL_ENV ?? '').trim().toLowerCase();
  if (!['local', 'test'].includes(name) || (env.NODE_ENV ?? '').trim().toLowerCase() === 'production') throw new ConfigurationError(['STORE_TEST_ADAPTER_SECRET']);
}
