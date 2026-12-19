import { useMemo } from 'react';
import { Platform as NativePlatform } from 'react-native';

import { BodyText, Button, MetaText, SectionTitle, Surface } from '../../components/ui';
import { useIdentity } from '../identity/IdentityProvider';
import { createSubscriptionApi } from './api';
import { readStoreConfig } from './config';
import { BENEFITS, deviceStore } from './model';
import { getPurchaseProvider } from './purchases';
import { useSubscription } from './useSubscription';

/** Onboarding preview: localized store prices and the paid benefits. It sells nothing itself; "See plans" opens the plan screen. */
export function PlansPreview({ onChoose }: { onChoose: () => void }) {
  const { identity } = useIdentity();
  const api = useMemo(() => (identity ? createSubscriptionApi((path, init) => identity.request(path, init)) : null), [identity]);
  const { productIds, proPlusLimits } = useMemo(() => readStoreConfig(), []);
  const sub = useSubscription({ api, provider: getPurchaseProvider(), productIds, proPlusLimits, device: deviceStore(NativePlatform.OS) });
  return (
    <Surface>
      <SectionTitle>Paid plans</SectionTitle>
      <BodyText>{BENEFITS.ai}</BodyText>
      <BodyText>{BENEFITS.voice}</BodyText>
      {sub.plans.length > 0 ? (
        sub.plans.map((plan) => (
          <MetaText key={plan.tier}>
            {[`${plan.name}:`, plan.month ? `${plan.month.priceText} monthly` : null, plan.year ? `${plan.year.priceText} yearly` : null].filter(Boolean).join(' ')}
            {plan.difference ? `. ${plan.difference}` : ''}
          </MetaText>
        ))
      ) : (
        <MetaText>Paid plans are not available in this build yet.</MetaText>
      )}
      {sub.plans.length > 0 ? <Button label="See plans" kind="secondary" onPress={onChoose} /> : null}
    </Surface>
  );
}
