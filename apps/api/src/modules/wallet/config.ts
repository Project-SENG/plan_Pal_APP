import { ConfigurationError } from '../../config.js';
import { PLATFORMS, type Platform } from '../entitlements/lifecycle.js';
import { PLAN_UNITS, type PlanUnit } from '../usage/plan.js';

export type TopUpProduct = Readonly<{ unit: PlanUnit; units: number }>;
export type TopUpCatalog = ReadonlyMap<string, TopUpProduct>;
export const topUpKey = (platform: Platform, productId: string) => `${platform}:${productId}`;

export const MAX_TOPUP_UNITS = 100_000;

/**
 * STORE_TOPUPS: comma-separated `platform:product_id=unit:quantity`, for example
 * `apple:planpal.topup.ai50=ai_job:50,google:planpal.topup.voice600=audio_second:600`. A product that is not listed grants nothing.
 * Pack sizes and product ids are the owner's decisions (DC-055); none is built in. A bad entry stops startup and names the variable only.
 */
export function readTopUpCatalog(env: Readonly<Record<string, string | undefined>>): TopUpCatalog {
  const map = new Map<string, TopUpProduct>();
  const raw = (env.STORE_TOPUPS ?? '').trim();
  if (!raw) return map;
  for (const entry of raw.split(',').map((item) => item.trim()).filter(Boolean)) {
    const match = /^(apple|google):([A-Za-z0-9._:-]{1,150})=([a-z_]+):(\d{1,6})$/.exec(entry);
    const units = match ? Number(match[4]) : 0;
    if (!match || !PLATFORMS.includes(match[1] as Platform) || !(PLAN_UNITS as readonly string[]).includes(match[3]!) || units < 1 || units > MAX_TOPUP_UNITS) {
      throw new ConfigurationError(['STORE_TOPUPS']);
    }
    map.set(topUpKey(match[1] as Platform, match[2]!), { unit: match[3] as PlanUnit, units });
  }
  return map;
}
