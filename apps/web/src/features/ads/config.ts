import { parseAudience, parseMode, type Audience, type AdsMode } from './core';

export type AdsConfig = Readonly<{ mode: AdsMode; audience: Audience }>;

/** Build-time settings. Both default to the safe value: ads off, audience undeclared. */
export function readAdsConfig(env: Readonly<Record<string, unknown>>): AdsConfig {
  return { mode: parseMode(env.VITE_PLAN_PAL_ADS_MODE), audience: parseAudience(env.VITE_PLAN_PAL_ADS_AUDIENCE) };
}
