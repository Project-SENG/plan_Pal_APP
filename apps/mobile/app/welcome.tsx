import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback } from 'react';
import { BackHandler } from 'react-native';

import { BodyText, Button, MetaText, Page, SectionTitle, Surface } from '../src/components/ui';
import { useIdentity } from '../src/features/identity/IdentityProvider';
import { FREE_CORE } from '../src/features/subscription/model';
import { usePlanChoice } from '../src/features/subscription/planChoice';
import { PlansPreview } from '../src/features/subscription/PlansPreview';

/** DC-057 onboarding. Free is the first and default choice; paid plans are shown below, never in the way. */
export default function WelcomeScreen() {
  const router = useRouter();
  const owner = useIdentity().snapshot.session?.user.id ?? null;
  const { markSeen } = usePlanChoice(owner);
  const finish = useCallback((next: '/' | '/subscription') => { markSeen(); router.replace(next); }, [markSeen, router]);
  // Android Back means "not now": the same as Continue with Free, so Back never leads to this screen again.
  useFocusEffect(useCallback(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { finish('/'); return true; });
    return () => subscription.remove();
  }, [finish]));
  return (
    <Page testID="screen-welcome">
      <Surface>
        <SectionTitle>Welcome to Plan Pal</SectionTitle>
        <BodyText>{FREE_CORE}</BodyText>
        <Button label="Continue with Free" onPress={() => finish('/')} />
        <MetaText>You can change your plan any time in Settings.</MetaText>
      </Surface>
      <PlansPreview onChoose={() => finish('/subscription')} />
    </Page>
  );
}
