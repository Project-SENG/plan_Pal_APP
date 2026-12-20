import type { ComponentType } from 'react';

/**
 * DC-062: the part of `react-native-google-mobile-ads` that this app uses, and nothing else. There is deliberately no rewarded,
 * interstitial, app-open or native-ad member here: no rewarded format can be reached through this type.
 *
 * The package is NOT installed until the owner approves it (DC-064 `adSdks`, docs/runbooks/advertising.md): until then `loadAdsSdk()`
 * returns null and every native slot collapses. Once approved, it is added at 17.6.1 with its Expo plugin. Nothing here initialises the
 * SDK: that happens in prepareAds(), and only after the decision rules allowed an ad.
 */
export type AdsSdk = Readonly<{
  mobileAds: () => { initialize(): Promise<unknown>; setRequestConfiguration(configuration: Readonly<{ tagForChildDirectedTreatment: boolean; tagForUnderAgeOfConsent: boolean; maxAdContentRating: string }>): Promise<void> };
  AdsConsent: { gatherConsent(): Promise<unknown>; getConsentInfo(): Promise<{ canRequestAds: boolean }> };
  BannerAd: ComponentType<{
    unitId: string; size: string; requestOptions?: { requestNonPersonalizedAdsOnly?: boolean };
    onAdLoaded?: () => void; onAdFailedToLoad?: (error: unknown) => void; onAdClicked?: () => void;
  }>;
  BannerAdSize: { BANNER: string };
  TestIds: { BANNER: string };
  MaxAdContentRating: { PG: string };
}>;

let override: AdsSdk | null | undefined;
/** Tests install a fake here. Pass undefined to go back to the real lookup. */
export const setAdsSdk = (sdk: AdsSdk | null | undefined) => { override = sdk; };

/** The installed SDK, or null. The require sits in try/catch so a build without the package still bundles (an optional dependency). */
export function loadAdsSdk(): AdsSdk | null {
  if (override !== undefined) return override;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const module = require('react-native-google-mobile-ads') as Record<string, unknown>;
    return {
      mobileAds: module.default as AdsSdk['mobileAds'], AdsConsent: module.AdsConsent as AdsSdk['AdsConsent'], BannerAd: module.BannerAd as AdsSdk['BannerAd'],
      BannerAdSize: module.BannerAdSize as AdsSdk['BannerAdSize'], TestIds: module.TestIds as AdsSdk['TestIds'], MaxAdContentRating: module.MaxAdContentRating as AdsSdk['MaxAdContentRating'],
    };
  } catch { return null; }
}

let preparing: Promise<boolean> | null = null;
export const resetAdsPreparation = () => { preparing = null; };

/**
 * Runs once per app start, and only after the decision allowed an ad: Google's consent flow (shows its own form where the law requires one),
 * then, only if it says ads may be requested, the audience tags and the SDK start. A paid or undecided session never gets here, so the SDK
 * is never initialised for it.
 */
export function prepareAds(sdk: AdsSdk): Promise<boolean> {
  preparing ??= (async () => {
    try {
      await sdk.AdsConsent.gatherConsent();
      if (!(await sdk.AdsConsent.getConsentInfo()).canRequestAds) return false;
      await sdk.mobileAds().setRequestConfiguration({ tagForChildDirectedTreatment: false, tagForUnderAgeOfConsent: false, maxAdContentRating: sdk.MaxAdContentRating.PG });
      await sdk.mobileAds().initialize();
      return true;
    } catch { return false; }
  })();
  return preparing;
}
