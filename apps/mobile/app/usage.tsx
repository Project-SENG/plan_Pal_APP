import { useMemo } from 'react';
import { Platform as NativePlatform } from 'react-native';

import { useIdentity } from '../src/features/identity/IdentityProvider';
import { createSubscriptionApi } from '../src/features/subscription/api';
import { deviceStore } from '../src/features/subscription/model';
import { getPurchaseProvider } from '../src/features/subscription/purchases';
import { createUsageApi } from '../src/features/usage/api';
import { UsageScreen } from '../src/features/usage/UsageScreen';

// Packs come from the server's STORE_TOPUPS catalogue (DC-067 / DC-055). The app bundles no catalogue yet,
// so purchase is shown as unavailable rather than inventing product ids or sizes.
const PACKS = [] as const;

/** Usage and credits route (DC-068). It is only mounted for signed-in people. */
export default function UsageRoute() {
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
  const locale = Intl.DateTimeFormat().resolvedOptions().locale;

  return (
    <UsageScreen
      api={api}
      provider={getPurchaseProvider()}
      device={deviceStore(NativePlatform.OS)}
      packs={PACKS}
      locale={locale}
      bindingToken={bindingToken}
    />
  );
}
