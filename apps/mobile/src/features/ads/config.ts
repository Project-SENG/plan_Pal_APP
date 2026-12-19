import Constants from 'expo-constants';
import { Platform } from 'react-native';

import { parseAudience, parseMode, type Audience, type AdsMode } from '../../../../web/src/features/ads/core';

export type NativeAdsConfig = Readonly<{ mode: AdsMode; audience: Audience; unitId: string | null }>;

/** Build settings from `extra.ads` (set only when PLAN_PAL_ADS_* variables are present). Missing means off, audience undeclared, no unit. */
export function readNativeAdsConfig(extra: unknown = Constants.expoConfig?.extra, os: string = Platform.OS): NativeAdsConfig {
  const ads = (typeof extra === 'object' && extra !== null ? (extra as { ads?: unknown }).ads : undefined) as Record<string, unknown> | undefined;
  const unit = os === 'ios' ? ads?.iosBannerUnitId : ads?.androidBannerUnitId;
  return { mode: parseMode(ads?.mode), audience: parseAudience(ads?.audience), unitId: typeof unit === 'string' && unit ? unit : null };
}
