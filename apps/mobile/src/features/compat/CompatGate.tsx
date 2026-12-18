import Constants from 'expo-constants';
import { useEffect, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';

import { MetaText, Page } from '../../components/ui';
import { readIdentityConfig } from '../identity/config';
import { readClientInfo } from './clientInfo';
import { readCompatConfig } from './config';
import { fetchPolicy, upgradeDetail } from './policy';
import { clearUpgradeRequired, reportUpgradeRequired, useCompatState } from './store';
import { UpdateRequiredScreen } from './UpdateRequiredScreen';

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * DC-051: wraps the whole app. On launch and whenever the app returns to the foreground it reads the public
 * version policy. A build the server no longer supports sees the update screen, and nothing below the gate
 * (sign-in, session restore, API calls) runs. A 426 answer to any API call reaches the same screen through the store.
 * An unreachable policy never blocks the app: the first API call is still refused if the build is unsupported.
 */
export function CompatGate({
  children,
  apiUrl = readIdentityConfig(Constants.expoConfig?.extra)?.apiUrl ?? null,
  fetchImpl,
}: {
  children: ReactNode;
  apiUrl?: string | null;
  fetchImpl?: Fetch;
}) {
  const state = useCompatState();
  const [checked, setChecked] = useState(apiUrl === null);
  const info = readClientInfo();
  const config = readCompatConfig(Constants.expoConfig?.extra);
  const configuredUrl = info?.platform === 'ios' ? config.storeUrlIos : config.storeUrlAndroid;

  useEffect(() => {
    if (!apiUrl) return undefined;
    let live = true;
    const check = async () => {
      const policy = await fetchPolicy(apiUrl, readClientInfo(), fetchImpl);
      if (!live) return;
      const detail = policy ? upgradeDetail(policy, readClientInfo(), configuredUrl) : null;
      if (detail) reportUpgradeRequired(detail);
      else if (policy) clearUpgradeRequired(); // an unreachable policy proves nothing, so it never clears the screen
      setChecked(true);
    };
    void check();
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') void check();
    });
    return () => {
      live = false;
      subscription.remove();
    };
    // The policy is read once per mount and per foreground; the inputs do not change while mounted.
  }, [apiUrl]);

  if (state.status === 'update_required') {
    return <UpdateRequiredScreen detail={state.detail} currentVersion={info?.version ?? null} configuredStoreUrl={configuredUrl} />;
  }
  if (!checked) {
    return (
      <Page testID="screen-version-check">
        <MetaText>Checking for updates…</MetaText>
      </Page>
    );
  }
  return <>{children}</>;
}
