import { useCallback, useEffect, useMemo, useState } from 'react';

import { DEFAULT_CHOICE, type AdsChoice, type AdsContext, type EntitlementInput } from '../../../../web/src/features/ads/core';
import { useIdentity } from '../identity/IdentityProvider';
import { useConnection } from '../offline/connection';
import { createSubscriptionApi } from '../subscription/api';
import { readNativeAdsConfig } from './config';
import { readChoice, writeChoice } from './choice';

/** The verified entitlement of the signed-in account. Loading, signed out and failed all mean "not free": no ad is requested. */
export function useEntitlementInput(): EntitlementInput {
  const { identity } = useIdentity();
  const [state, setState] = useState<EntitlementInput>({ status: 'loading', capabilities: [] });
  useEffect(() => {
    if (!identity) { setState({ status: 'loading', capabilities: [] }); return; }
    let live = true;
    setState({ status: 'loading', capabilities: [] });
    createSubscriptionApi((path, init) => identity.account.request(path, init)).read()
      .then(view => { if (live) setState({ status: 'ready', capabilities: [...view.entitlements] }); })
      .catch(() => { if (live) setState({ status: 'unavailable', capabilities: [] }); });
    return () => { live = false; };
  }, [identity]);
  return state;
}

export function useAdsChoice() {
  const { snapshot } = useIdentity();
  const owner = snapshot.session?.user.id ?? null;
  const [choice, setChoice] = useState<AdsChoice>(DEFAULT_CHOICE);
  useEffect(() => {
    let live = true;
    setChoice(DEFAULT_CHOICE);
    if (owner) void readChoice(owner).then(value => { if (live) setChoice(value); });
    return () => { live = false; };
  }, [owner]);
  const save = useCallback(async (next: AdsChoice) => {
    if (!owner) return false;
    const saved = await writeChoice(owner, next);
    if (saved) setChoice(next); // when it cannot be saved the shown value stays the stored (most private) one
    return saved;
  }, [owner]);
  return { choice, save };
}

export function useAdsContext(placement: string, contentCount: number) {
  const entitlement = useEntitlementInput();
  const { choice, save } = useAdsChoice();
  const { online } = useConnection();
  const config = useMemo(() => readNativeAdsConfig(), []);
  const context: AdsContext = useMemo(() => ({ placement, contentCount, entitlement, audience: config.audience, choice, online, mode: config.mode }), [placement, contentCount, entitlement, config, choice, online]);
  return { context, save, config };
}
