import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Modal } from '../../components/Modal';
import { AdRequestBudget, AdSlotSession, PLACEMENTS, decideAds, isFreeSession, routeClick, shouldAskConsent, type AdAdapter, type AdsContext, type AdsChoice, type Creative, isPlacement } from './core';

// One request budget for the whole page session (like native): remounting the slot cannot reset the 60 s gap or the 6/hour cap.
let budget = new AdRequestBudget();
/** Tests only: start a fresh budget. */
export const resetAdsBudget = () => { budget = new AdRequestBudget(); };

export const AD_INFO_TEXT = 'Your tasks, lists, notes, voice and typed commands are never used to choose or target an ad. Ads are chosen without them.';

/** PRV-01: Accept and Reject have equal weight. It never blocks the app and is shown only where an ad could appear. */
export function AdsConsentCard({ onChoose }: { onChoose: (choice: AdsChoice) => void }) {
  return (
    <section className="pp-card ads-consent" aria-label="Advertising choice" data-testid="ads-consent">
      <h3>Ads in Plan Pal</h3>
      <p>The free plan can show one labelled ad in the template gallery. Your tasks are never used for ads. Paid plans show no ads.</p>
      <div className="sh-actions">
        <button type="button" className="pp-btn" onClick={() => onChoose({ version: 1, ads: 'allowed', personalized: false })}>Accept ads</button>
        <button type="button" className="pp-btn" onClick={() => onChoose({ version: 1, ads: 'declined', personalized: false })}>Reject ads</button>
        <Link className="pp-btn" to="/settings">Manage</Link>
      </div>
    </section>
  );
}

/** The presentational part, used by the slot and by tests and the screenshot harness. */
export function AdView({ creative, provider, onClick, onInfo }: { creative: Creative; provider: string; onClick: () => void; onInfo: () => void }) {
  const height = PLACEMENTS.templates_gallery_end.fixedHeight;
  return (
    <aside className="pp-card ads-slot" style={{ minHeight: height }} aria-label="Advertisement" data-testid="ad-slot">
      <p className="ads-label"><strong>Advertisement</strong> · Sponsored by {creative.advertiser} · via {provider}</p>
      <p className="ads-title">{creative.title}</p>
      <p className="ads-body">{creative.body}</p>
      <div className="sh-actions">
        <a className="pp-btn" href={creative.href} target="_blank" rel="noopener noreferrer sponsored" onClick={(event) => { event.preventDefault(); onClick(); }}>{creative.cta}</a>
        <button type="button" className="pp-btn pp-btn--ghost" onClick={onInfo}>Ad info</button>
        <Link className="pp-btn pp-btn--ghost" to="/billing">Go ad-free</Link>
      </div>
    </aside>
  );
}

export function AdSlotView({ context, onChoose, adapter }: { context: AdsContext; onChoose: (choice: AdsChoice) => boolean | void; adapter: AdAdapter }) {
  const decision = decideAds(context);
  const [creative, setCreative] = useState<Creative | null>(null);
  const [info, setInfo] = useState(false);
  const allowed = decision.show;
  useEffect(() => {
    if (!allowed) { setCreative(null); return; }
    // One session per time the ad becomes allowed: it counts its requests and can never request again once closed.
    const session = new AdSlotSession(adapter, budget);
    let live = true;
    void session.load({ show: true, personalized: false }).then(() => { if (live) setCreative(session.creative); });
    return () => { live = false; session.close(); };
  }, [allowed, adapter]);

  if (!isPlacement(context.placement) || isFreeSession(context.entitlement) === false) return null;
  if (shouldAskConsent(context)) return <AdsConsentCard onChoose={onChoose} />;
  if (!decision.show || !creative) return null;
  return <>
    <AdView creative={creative} provider={adapter.provider} onClick={() => { routeClick(creative, (href) => { window.open(href, '_blank', 'noopener,noreferrer'); }); }} onInfo={() => setInfo(true)} />
    <Modal open={info} title="Ad info" onClose={() => setInfo(false)}>
      <p>{AD_INFO_TEXT}</p>
      <div className="sh-actions">
        <Link className="pp-btn" to="/settings">Manage privacy</Link>
        <button type="button" className="pp-btn" data-autofocus onClick={() => setInfo(false)}>Close</button>
      </div>
    </Modal>
  </>;
}
