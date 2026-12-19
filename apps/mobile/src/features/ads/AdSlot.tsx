import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';

import { AdRequestBudget, PLACEMENTS, decideAds, isFreeSession, isPlacement, resolveUnitId, shouldAskConsent, type AdsChoice, type AdsContext } from '../../../../web/src/features/ads/core';
import { BodyText, Button, MetaText, SectionTitle, Surface } from '../../components/ui';
import { useTheme } from '../../theme/useTheme';
import { prepareAds, loadAdsSdk, type AdsSdk } from './sdk';
import { useAdsContext } from './useAds';

export const AD_INFO_TEXT = 'Your tasks, lists, notes, voice and typed commands are never used to choose or target an ad. Ads are chosen without them.';

// One budget for the whole app run: a screen that mounts and unmounts quickly cannot turn into a burst of ad requests.
let budget = new AdRequestBudget();
export const resetAdsBudget = () => { budget = new AdRequestBudget(); };

/** PRV-01: Accept and Reject have the same weight. It never blocks the app and appears only where an ad could appear. */
export function AdsConsentCard({ onChoose, onManage }: { onChoose: (choice: AdsChoice) => void; onManage: () => void }) {
  return (
    <Surface>
      <View testID="ads-consent" accessibilityRole="summary">
        <SectionTitle>Ads in Plan Pal</SectionTitle>
        <BodyText>The free plan can show one labelled ad in the template gallery. Your tasks are never used for ads. Paid plans show no ads.</BodyText>
        <Button kind="secondary" label="Accept ads" onPress={() => onChoose({ version: 1, ads: 'allowed', personalized: false })} />
        <Button kind="secondary" label="Reject ads" onPress={() => onChoose({ version: 1, ads: 'declined', personalized: false })} />
        <Button kind="secondary" label="Manage" onPress={onManage} />
      </View>
    </Surface>
  );
}

/**
 * ADS-01. Render this as the LAST child of the Templates gallery, once, with the number of template cards on screen.
 * It renders nothing (no container, no gap) for paid sessions, while the plan is loading or unreadable, with ads declined or switched
 * off, offline, with no cards, and when the SDK is not installed. A failed or empty ad collapses silently (ADS-04).
 */
export function AdSlot({ placement, contentCount }: { placement: string; contentCount: number }) {
  const { context, save, config } = useAdsContext(placement, contentCount);
  return <AdSlotView context={context} unitConfigured={config.unitId} onChoose={save} />;
}

export function AdSlotView({ context, unitConfigured, onChoose, sdk = loadAdsSdk() }: {
  context: AdsContext; unitConfigured: string | null; onChoose: (choice: AdsChoice) => unknown; sdk?: AdsSdk | null;
}) {
  const theme = useTheme();
  const router = useRouter();
  const decision = decideAds(context);
  const [stage, setStage] = useState<'idle' | 'preparing' | 'loading' | 'loaded' | 'failed'>('idle');
  const [info, setInfo] = useState(false);
  const allowed = decision.show && sdk !== null;
  const unitId = sdk ? resolveUnitId(context.mode, unitConfigured, sdk.TestIds.BANNER) : null;

  useEffect(() => {
    if (!allowed || !sdk || !unitId) { setStage('idle'); return; }
    let live = true;
    // Nothing is initialised or requested before this point; a refused budget or a refused consent keeps the slot collapsed.
    void prepareAds(sdk).then(ready => { if (live) setStage(ready && budget.tryRequest(Date.now()) ? 'loading' : 'failed'); });
    return () => { live = false; setStage('idle'); };
  }, [allowed, sdk, unitId]);

  if (!isPlacement(context.placement) || !isFreeSession(context.entitlement)) return null;
  if (shouldAskConsent(context)) return <AdsConsentCard onChoose={onChoose} onManage={() => router.push('/settings')} />;
  if (!allowed || !sdk || !unitId || stage === 'idle' || stage === 'preparing' || stage === 'failed') return null;
  const Banner = sdk.BannerAd;
  const personalized = decision.show && decision.personalized;
  return (
    <View testID="ad-slot" style={{ minHeight: stage === 'loaded' ? PLACEMENTS.templates_gallery_end.fixedHeight : 0, height: stage === 'loaded' ? undefined : 0, overflow: 'hidden' }}>
      <Surface>
        <MetaText>Advertisement · via Google AdMob</MetaText>
        <View style={{ alignItems: 'center', minHeight: 50, backgroundColor: theme.color.surface }}>
          <Banner
            unitId={unitId} size={sdk.BannerAdSize.BANNER} requestOptions={{ requestNonPersonalizedAdsOnly: !personalized }}
            onAdLoaded={() => setStage('loaded')} onAdFailedToLoad={() => setStage('failed')}
          />
        </View>
        <Button kind="secondary" label="Ad info" onPress={() => setInfo(value => !value)} />
        <Button kind="secondary" label="Go ad-free" onPress={() => router.push('/subscription')} />
        {info ? (
          <View testID="ad-info">
            <BodyText>{AD_INFO_TEXT}</BodyText>
            <Button kind="secondary" label="Manage privacy" onPress={() => router.push('/settings')} />
            <Button kind="secondary" label="Close" onPress={() => setInfo(false)} />
          </View>
        ) : null}
      </Surface>
    </View>
  );
}
