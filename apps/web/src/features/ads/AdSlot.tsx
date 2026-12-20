import { useMemo } from 'react';
import { config as adsConfig } from './runtime';
import { SponsoredAdapter } from './sponsored';
import { useAdsContext } from './useAds';
import { AdSlotView } from './AdViews';
import type { AdAdapter } from './core';

export { AD_INFO_TEXT, AdSlotView, AdView, AdsConsentCard } from './AdViews';

/**
 * ADS-01. Render this as the LAST child of the Templates gallery, once, with the number of template cards on screen.
 * It renders nothing (no container, no gap) for paid sessions, while the plan is loading or unreadable, with ads declined or off,
 * offline, and when the gallery has no cards. A failed or empty ad collapses silently (ADS-04).
 */
export function AdSlot({ placement, contentCount, adapter }: { placement: string; contentCount: number; adapter?: AdAdapter }) {
  const { context, save } = useAdsContext(placement, contentCount);
  const fallback = useMemo(() => new SponsoredAdapter(adsConfig.mode), []);
  return <AdSlotView context={context} onChoose={save} adapter={adapter ?? fallback} />;
}

