import { useState } from 'react';

import { isFreeSession } from '../../../../web/src/features/ads/core';
import { BodyText, Button, Notice, SectionTitle, Surface } from '../../components/ui';
import { useEntitlementInput, useAdsChoice } from './useAds';
import { readNativeAdsConfig } from './config';

/**
 * PRV-02 / PRV-04: the account's ad settings. Defaults are off. A change applies at once and is saved; if it cannot be saved the shown
 * value stays the stored one (the most private) and says so. Paid sessions are told there are no ads and see no controls.
 */
export function AdsSettingsSection() {
  const config = readNativeAdsConfig();
  // A build with ads switched off (the default) has nothing to choose: no section and no plan lookup.
  if (config.audience !== 'general' || config.mode === 'off') return null;
  return <AdsSettingsControls />;
}

function AdsSettingsControls() {
  const entitlement = useEntitlementInput();
  const { choice, save } = useAdsChoice();
  const [failed, setFailed] = useState(false);
  const change = async (next: typeof choice) => setFailed(!(await save(next)));
  return (
    <Surface>
      <SectionTitle>Advertising</SectionTitle>
      {entitlement.status !== 'ready' ? <BodyText>Checking your plan. No ads are requested meanwhile.</BodyText>
        : !isFreeSession(entitlement) ? <BodyText>Your plan is ad-free. Plan Pal makes no ad requests for you.</BodyText>
          : <>
            <BodyText>The free plan can show one labelled ad in the template gallery. Your tasks, notes and voice are never used to choose an ad.</BodyText>
            <Button kind="secondary" label={choice.ads === 'allowed' ? 'Ads: on. Turn off' : 'Ads: off. Turn on'}
              onPress={() => void change({ version: 1, ads: choice.ads === 'allowed' ? 'declined' : 'allowed', personalized: false })} />
            <Button kind="secondary" label={choice.personalized ? 'Ads personalisation: on. Turn off' : 'Ads personalisation: off. Turn on'} disabled={choice.ads !== 'allowed'}
              onPress={() => void change({ version: 1, ads: 'allowed', personalized: !choice.personalized })} />
          </>}
      {failed ? <Notice tone="error">Your choice could not be saved. The previous setting is kept.</Notice> : null}
    </Surface>
  );
}
