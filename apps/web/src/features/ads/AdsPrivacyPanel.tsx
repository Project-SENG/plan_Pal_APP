import { useState } from 'react';
import { Banner } from '../../components/Parts';
import { config } from './runtime';
import { isFreeSession } from './core';
import { useAdsChoice, useEntitlementInput } from './useAds';

/**
 * PRV-02 / PRV-04: the account's ad settings. Defaults are off. A change applies at once and is saved; if it cannot be saved
 * the control keeps the value that is stored (the most private one) and says so. Paid sessions see that there are no ads.
 */
export function AdsPrivacyPanel() {
  // A build with ads off (the default) or an undeclared audience has nothing to choose: no card and no plan lookup.
  if (config.audience !== 'general' || config.mode === 'off') return null;
  return <AdsPrivacyControls />;
}

function AdsPrivacyControls() {
  const entitlement = useEntitlementInput();
  const { choice, save } = useAdsChoice();
  const [failed, setFailed] = useState(false);
  const change = (next: typeof choice) => setFailed(!save(next));
  return <section className="pp-card" aria-labelledby="ads-privacy-title" data-testid="ads-privacy">
    <h2 id="ads-privacy-title">Advertising</h2>
    {entitlement.status !== 'ready'
      ? <p role="status">Checking your plan. No ads are requested meanwhile.</p>
      : !isFreeSession(entitlement)
        ? <p role="status">Your plan is ad-free. Plan Pal makes no ad requests for you.</p>
        : <>
          <p>The free plan can show one labelled ad in the template gallery. Your tasks, notes and voice are never used to choose an ad.</p>
          <label className="sh-radio">
            <input type="checkbox" className="pp-check" checked={choice.ads === 'allowed'}
              onChange={(event) => change({ version: 1, ads: event.target.checked ? 'allowed' : 'declined', personalized: false })} />
            <span>Show ads</span>
          </label>
          <label className="sh-radio">
            <input type="checkbox" className="pp-check" checked={choice.personalized} disabled={choice.ads !== 'allowed'}
              onChange={(event) => change({ version: 1, ads: 'allowed', personalized: event.target.checked })} />
            <span>Ads personalisation (off by default)</span>
          </label>
        </>}
    {failed && <Banner kind="err">Your choice could not be saved. The previous setting is kept.</Banner>}
  </section>;
}
