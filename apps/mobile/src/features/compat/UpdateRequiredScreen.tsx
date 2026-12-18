import { Linking, Platform } from 'react-native';

import { BodyText, Button, MetaText, Notice, Page, SectionTitle, Surface } from '../../components/ui';
import { usableStoreUrl } from './policy';
import type { UpgradeDetail } from './store';

/**
 * DC-051: shown instead of the app when the server will no longer serve this build.
 * It says what happened, which version is needed and offers the store link. It never
 * shows a request id, token or server text, and it makes clear that no data was lost.
 */
export function UpdateRequiredScreen({
  detail,
  currentVersion,
  configuredStoreUrl,
  openUrl = (url) => Linking.openURL(url),
}: {
  detail: UpgradeDetail;
  currentVersion: string | null;
  configuredStoreUrl: string | null;
  openUrl?: (url: string) => Promise<unknown>;
}) {
  const url = usableStoreUrl(detail.updateUrl) ?? usableStoreUrl(configuredStoreUrl);
  const store = Platform.OS === 'ios' ? 'the App Store' : 'Google Play';
  return (
    <Page testID="screen-update-required">
      <Surface>
        <SectionTitle>Update Plan Pal to continue</SectionTitle>
        <BodyText>
          {`This version of Plan Pal${currentVersion ? ` (${currentVersion})` : ''} is no longer supported by the Plan Pal service, so the app is paused.`}
        </BodyText>
        <BodyText>
          {detail.minimumVersion ? `Install version ${detail.minimumVersion} or newer from ${store}.` : `Install the latest version from ${store}.`}
        </BodyText>
        <MetaText>Your tasks, plans and settings are safe on the server. Nothing was changed or deleted.</MetaText>
        <Button
          label={`Open ${store}`}
          disabled={!url}
          accessibilityHint="Opens the store page for Plan Pal"
          onPress={() => {
            if (url) void openUrl(url).catch(() => undefined);
          }}
        />
        {!url ? (
          <Notice tone="info">
            The store link is not set up in this build. Open {store} yourself, search for Plan Pal and update.
          </Notice>
        ) : null}
      </Surface>
    </Page>
  );
}
