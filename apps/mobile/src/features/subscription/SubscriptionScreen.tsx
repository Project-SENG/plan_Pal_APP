import { Platform as NativePlatform } from 'react-native';

import { BodyText, Button, MetaText, Notice, Page } from '../../components/ui';
import { useIdentity } from '../identity/IdentityProvider';
import { useMemo } from 'react';
import { createSubscriptionApi } from './api';
import { readStoreConfig } from './config';
import { canBuy, deviceStore } from './model';
import { PlanCards, StandingCard } from './PlanView';
import { getPurchaseProvider } from './purchases';
import { useSubscription } from './useSubscription';

/** DC-057: understand, buy, restore and manage the subscription. Free is always available and never gated. */
export function SubscriptionScreen() {
  const { identity } = useIdentity();
  const api = useMemo(() => (identity ? createSubscriptionApi((path, init) => identity.request(path, init)) : null), [identity]);
  const { productIds, proPlusLimits } = useMemo(() => readStoreConfig(), []);
  const device = deviceStore(NativePlatform.OS);
  const sub = useSubscription({ api, provider: getPurchaseProvider(), productIds, proPlusLimits, device });
  const entitlement = sub.entitlement;

  return (
    <Page testID="screen-subscription">
      {sub.status === 'loading' ? <BodyText>Checking your plan…</BodyText> : null}
      {sub.status === 'unavailable' ? (
        <>
          <Notice tone="info">Subscriptions are not available right now. Everything free still works.</Notice>
          <Button label="Try again" kind="secondary" onPress={() => void sub.reload()} />
        </>
      ) : null}
      {sub.message ? <Notice tone="info">{sub.message}</Notice> : null}
      {entitlement ? <StandingCard entitlement={entitlement} device={device} /> : null}
      {entitlement && canBuy(entitlement) ? (
        sub.plans.length > 0 && sub.purchasesAvailable ? (
          <PlanCards plans={sub.plans} platform={device} busy={sub.busy !== null} onBuy={(key) => void sub.buy(key)} />
        ) : (
          <MetaText>Paid plans are not available in this build yet. You can keep using Plan Pal for free.</MetaText>
        )
      ) : null}
      {entitlement && sub.purchasesAvailable ? (
        <Button label={sub.busy === 'restoring' ? 'Restoring…' : 'Restore purchases'} kind="secondary" disabled={sub.busy !== null} onPress={() => void sub.restore()} />
      ) : null}
    </Page>
  );
}
