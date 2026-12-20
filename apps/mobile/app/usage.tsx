import { useMemo } from 'react';
import { Platform as NativePlatform } from 'react-native';
import { useRouter } from 'expo-router';

import { useIdentity } from '../src/features/identity/IdentityProvider';
import { createSubscriptionApi } from '../src/features/subscription/api';
import { deviceStore } from '../src/features/subscription/model';
import { getPurchaseProvider } from '../src/features/subscription/purchases';
import { createUsageApi } from '../src/features/usage/api';
import { UsageScreen } from '../src/features/usage/UsageScreen';

/** Usage and credits route (DC-068). It is only mounted for signed-in people. Packs come from GET /api/v1/wallet/packs. */
export default function UsageRoute() {
  const router = useRouter();
  const { identity } = useIdentity();
  const api = useMemo(() => (identity ? createUsageApi((path, init) => identity.request(path, init)) : null), [identity]);
  const subscriptionApi = useMemo(
    () => (identity ? createSubscriptionApi((path, init) => identity.request(path, init)) : null),
    [identity],
  );
  const bindingToken = useMemo(
    () => async () => {
      if (!subscriptionApi) throw new Error('Sign in to continue.');
      const entitlement = await subscriptionApi.read();
      return entitlement.account_binding_token;
    },
    [subscriptionApi],
  );
  const readBillingPeriod = useMemo(
    () => async () => {
      if (!subscriptionApi) return null;
      return (await subscriptionApi.read()).billing_period ?? null;
    },
    [subscriptionApi],
  );
  const locale = Intl.DateTimeFormat().resolvedOptions().locale;

  return (
    <UsageScreen
      api={api}
      provider={getPurchaseProvider()}
      device={deviceStore(NativePlatform.OS)}
      locale={locale}
      bindingToken={bindingToken}
      readBillingPeriod={readBillingPeriod}
      onAddTask={() => router.push('/task/new')}
    />
  );
}
