import Constants from 'expo-constants';
import { useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { Platform } from 'react-native';

import { BodyText, Button, MetaText, Notice, Page, SectionTitle, Surface, TextField } from '../src/components/ui';
import { AdsSettingsSection } from '../src/features/ads/AdsSettingsSection';
import { AiConsentSection } from '../src/features/consent/AiConsentSection';
import { API_CONTRACT } from '../src/features/compat/version';
import { useIdentity } from '../src/features/identity/IdentityProvider';
import type { NativeIdentity } from '../src/features/identity/identity';
import { useTheme } from '../src/theme/useTheme';

/** Pushed screen that reports the running build; returns with native back. */
export default function SettingsScreen() {
  const theme = useTheme();
  const router = useRouter();
  const config = Constants.expoConfig;
  const { identity, snapshot } = useIdentity();
  const request = useCallback(
    (path: string, init?: RequestInit) => (identity ? identity.account.request(path, init) : Promise.reject(new Error('Sign in to continue.'))),
    [identity],
  );
  return (
    <Page testID="screen-settings">
      <Surface>
        <SectionTitle>Account</SectionTitle>
        <BodyText>{`Signed in as ${snapshot.session?.user.email ?? 'unknown'}`}</BodyText>
        {/* Switching and signing out both clear this account's data from the device first. */}
        <MetaText>Signing out or switching deletes the task draft and saved lists from this device.</MetaText>
        <Button
          label="Switch account"
          kind="secondary"
          onPress={() => void identity?.signOut('Signed out. Sign in with the other account.')}
        />
        <Button label="Sign out" onPress={() => void identity?.signOut()} />
      </Surface>
      {/* DC-041: AI-sharing choice, stored on the server and revocable at any time. */}
      {identity ? <AiConsentSection request={request} /> : null}
      {/* DC-062: ad choice (free sessions only); paid sessions are told there are no ads. */}
      {identity ? <AdsSettingsSection /> : null}
      <Surface>
        <SectionTitle>Plan and subscription</SectionTitle>
        <BodyText>Free covers tasks, sync and automatic planning. Pro adds AI commands and voice.</BodyText>
        <Button label="Plan and subscription" kind="secondary" onPress={() => router.push('/subscription')} />
        <Button label="Usage and credits" kind="secondary" onPress={() => router.push('/usage')} />
      </Surface>
      <Surface>
        <SectionTitle>Availability</SectionTitle>
        <BodyText>Set the hours the planner may use to place your tasks.</BodyText>
        <Button label="Availability" kind="secondary" onPress={() => router.push('/availability')} />
      </Surface>
      <Surface>
        <SectionTitle>Invite friends</SectionTitle>
        <BodyText>Share your invite code and see who has joined. Rewards are shown on the invite screen.</BodyText>
        <Button label="Invite friends" kind="secondary" onPress={() => router.push('/referrals')} />
      </Surface>
      <Surface>
        <SectionTitle>About this build</SectionTitle>
        <BodyText>{`Plan Pal ${config?.version ?? 'unknown'}`}</BodyText>
        <MetaText>{`Platform: ${Platform.OS} ${String(Platform.Version)}`}</MetaText>
        <MetaText>{`Expo SDK: ${config?.sdkVersion ?? 'unknown'}`}</MetaText>
        <MetaText>{`Build ${Constants.nativeBuildVersion ?? 'unknown'}, API contract ${API_CONTRACT}`}</MetaText>
      </Surface>
      <Surface>
        <SectionTitle>Appearance</SectionTitle>
        <BodyText>{`Follows the system setting. Current: ${theme.scheme}.`}</BodyText>
      </Surface>
      <Button label="Microphone test" kind="secondary" onPress={() => router.push('/voice')} />
      {identity ? <DeleteAccount identity={identity} /> : null}
    </Page>
  );
}

/** DC-040 in-app deletion: explains what is deleted and kept, then asks for the password. */
function DeleteAccount({ identity }: { identity: NativeIdentity }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [key] = useState(() => `native-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

  async function remove() {
    if (busy || !password) return;
    setBusy(true);
    setError('');
    try {
      // Success signs out; the sign-in screen shows the outcome.
      await identity.deleteAccount(password, key);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Your account could not be deleted. Try again later.');
      setBusy(false);
    } finally {
      setPassword('');
    }
  }

  return (
    <Surface>
      <SectionTitle>Delete account</SectionTitle>
      {!open ? (
        <>
          <BodyText>Permanently delete your Plan Pal account and all of its data.</BodyText>
          <Button label="Delete account" kind="secondary" onPress={() => setOpen(true)} />
        </>
      ) : (
        <>
          <BodyText>
            Deleting your account signs you out on every device and permanently deletes your profile, goals,
            responsibilities, tasks, plans, schedules and classification history. It cannot be undone.
          </BodyText>
          <MetaText>
            Encrypted backups can hold your data until they expire under the service backup schedule. If a backup is
            restored, the deletion is applied again. A deletion record with no name, email or content is kept. Deleting
            your account does not cancel a subscription bought through an app store.
          </MetaText>
          <TextField
            label="Enter your password to confirm it is you"
            nativeID="delete-password"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            autoComplete="current-password"
            textContentType="password"
            autoCapitalize="none"
            editable={!busy}
          />
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Button
            label={busy ? 'Deleting…' : 'Permanently delete account'}
            disabled={busy || !password}
            onPress={() => void remove()}
          />
          <Button
            label="Cancel"
            kind="secondary"
            disabled={busy}
            onPress={() => {
              setOpen(false);
              setPassword('');
              setError('');
            }}
          />
        </>
      )}
    </Surface>
  );
}
