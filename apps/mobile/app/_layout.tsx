import { Redirect, Stack, usePathname } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { CompatGate } from '../src/features/compat/CompatGate';
import { IdentityProvider, useIdentity } from '../src/features/identity/IdentityProvider';
import { usePlanChoice } from '../src/features/subscription/planChoice';
import { useTheme } from '../src/theme/useTheme';

/**
 * Root native stack. Tabs sit at the root; task entry and settings are pushed
 * on top so the platform back gesture, Android hardware back and the header
 * back button all return to the previous screen.
 *
 * DC-036: account screens are reachable only with a verified session. A
 * recovery session reaches only the new-password screen.
 */
export default function RootLayout() {
  return (
    <SafeAreaProvider>
      {/* DC-051: an unsupported build sees the update screen; nothing below runs. */}
      <CompatGate>
        <IdentityProvider>
          <RootStack />
        </IdentityProvider>
      </CompatGate>
    </SafeAreaProvider>
  );
}

function RootStack() {
  const theme = useTheme();
  const { status, session } = useIdentity().snapshot;
  const signedIn = status === 'signedIn';
  const pathname = usePathname();
  // DC-057: the first time an account opens the app it is offered the plan choice, Free first. Only from the start
  // screen: a deep link (a task, the update screen, sign-in) is never taken over.
  const { seen } = usePlanChoice(signedIn ? (session?.user.id ?? null) : null);
  const signedOut = status === 'signedOut' || status === 'unconfigured' || status === 'loading';
  return (
    <>
      {signedIn && seen === false && pathname === '/' ? <Redirect href="/welcome" /> : null}
      <StatusBar style={theme.scheme === 'dark' ? 'light' : 'dark'} />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: theme.color.surface },
          headerTintColor: theme.color.primary,
          headerTitleStyle: { color: theme.color['text-primary'], fontWeight: '600' },
          headerShadowVisible: false,
          contentStyle: { backgroundColor: theme.color.canvas },
        }}
      >
        <Stack.Protected guard={signedIn}>
          <Stack.Screen name="(tabs)" options={{ headerShown: false, title: 'Home' }} />
          <Stack.Screen name="task/new" options={{ title: 'New task', presentation: 'modal' }} />
          <Stack.Screen name="task/[id]" options={{ title: 'Task' }} />
          <Stack.Screen name="command" options={{ title: 'Command', presentation: 'modal' }} />
          <Stack.Screen name="welcome" options={{ title: 'Welcome', headerShown: false }} />
          <Stack.Screen name="settings" options={{ title: 'Settings' }} />
          <Stack.Screen name="subscription" options={{ title: 'Plan and subscription' }} />
          <Stack.Screen name="usage" options={{ title: 'Usage and credits' }} />
          <Stack.Screen name="availability" options={{ title: 'Availability' }} />
          <Stack.Screen name="referrals" options={{ title: 'Invite friends' }} />
          <Stack.Screen name="voice" options={{ title: 'Voice' }} />
        </Stack.Protected>
        <Stack.Protected guard={signedOut}>
          <Stack.Screen name="sign-in" options={{ headerShown: false, title: 'Sign in' }} />
        </Stack.Protected>
        <Stack.Screen name="auth/recovery" options={{ title: 'Reset password' }} />
      </Stack>
    </>
  );
}
