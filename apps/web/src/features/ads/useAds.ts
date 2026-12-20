import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useIdentity } from '../identity/IdentityContext';
import { config } from './runtime';
import { readChoice, writeChoice } from './choice';
import { DEFAULT_CHOICE, type AdsChoice, type AdsContext, type EntitlementInput } from './core';
import { parseEntitlementInput } from './entitlement';

const storage = (): Storage | null => { try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; } };

export function useOnline() {
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' ? true : navigator.onLine);
  useEffect(() => {
    const up = () => setOnline(true); const down = () => setOnline(false);
    window.addEventListener('online', up); window.addEventListener('offline', down);
    return () => { window.removeEventListener('online', up); window.removeEventListener('offline', down); };
  }, []);
  return online;
}

/** The verified entitlement of the signed-in account. Loading, signed out and failed are all "not free": no ad is requested. */
export function useEntitlementInput(): EntitlementInput {
  const { account, session } = useIdentity();
  const owner = session?.user.id;
  const query = useQuery({ queryKey: [owner, 'entitlement-for-ads'], queryFn: () => account.request('/api/v1/entitlements'), enabled: Boolean(owner), retry: false, staleTime: 60_000 });
  if (!owner || query.isPending) return { status: 'loading', capabilities: [] };
  if (query.isError) return { status: 'unavailable', capabilities: [] };
  return parseEntitlementInput(query.data);
}

export function useAdsChoice() {
  const { session } = useIdentity();
  const owner = session?.user.id ?? '';
  const [choice, setChoice] = useState<AdsChoice>(() => owner ? readChoice(storage(), owner) : DEFAULT_CHOICE);
  useEffect(() => { setChoice(owner ? readChoice(storage(), owner) : DEFAULT_CHOICE); }, [owner]);
  const save = useCallback((next: AdsChoice) => {
    if (!owner) return false;
    const saved = writeChoice(storage(), owner, next);
    if (saved) setChoice(next);
    return saved; // when false the shown value stays what it was: the most private one that is stored
  }, [owner]);
  return { choice, save };
}

export function useAdsContext(placement: string, contentCount: number) {
  const entitlement = useEntitlementInput();
  const { choice, save } = useAdsChoice();
  const online = useOnline();
  const context: AdsContext = useMemo(() => ({ placement, contentCount, entitlement, audience: config.audience, choice, online, mode: config.mode }), [placement, contentCount, entitlement, choice, online]);
  return { context, save, mode: config.mode };
}
