import type { ConfigContext, ExpoConfig } from 'expo/config';

/**
 * Native app configuration for iOS and Android (DC-035).
 *
 * Store identifiers, the EAS project and signing credentials belong to the
 * owner (Blueprint 16.1). Until the owner settles them, builds use the
 * development identifiers below. Set the PLAN_PAL_* variables to override
 * them without editing this file. Never put credentials here.
 */
const DEV_IOS_BUNDLE_ID = 'app.planpal.dev';
const DEV_ANDROID_PACKAGE = 'app.planpal.dev';

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/**
 * Identity configuration (DC-036). The Supabase project, the API origin and the
 * verified link domain are owner-controlled. The publishable key is public by
 * design; never put a service-role key here. Missing values leave sign-in
 * unavailable instead of pointing the app at a guessed project.
 */
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function linkDomain(): string | undefined {
  const domain = optionalEnv('PLAN_PAL_LINK_DOMAIN')?.toLowerCase();
  if (domain && !HOST.test(domain)) throw new Error('PLAN_PAL_LINK_DOMAIN must be a bare host name, such as app.example.com.');
  return domain;
}

/**
 * DC-051 update screen. The store pages are owner-controlled and unknown until the apps are published, so the
 * default is a clearly marked placeholder on the reserved .invalid host: the update screen treats it as "not set"
 * and disables its store button instead of opening a made-up page. Set PLAN_PAL_STORE_URL_IOS and
 * PLAN_PAL_STORE_URL_ANDROID in the EAS environment before the first store build.
 */
export const STORE_URL_PLACEHOLDER = 'https://store-link-not-set.invalid/plan-pal';

function storeUrl(name: string): string {
  const value = optionalEnv(name);
  if (!value) return STORE_URL_PLACEHOLDER;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    // fall through to the error below
  }
  throw new Error(`${name} must be an https store page URL.`);
}

function identityExtra(domain: string | undefined) {
  const supabaseUrl = optionalEnv('PLAN_PAL_SUPABASE_URL');
  const supabaseKey = optionalEnv('PLAN_PAL_SUPABASE_PUBLISHABLE_KEY');
  const apiUrl = optionalEnv('PLAN_PAL_API_URL');
  if (!supabaseUrl && !supabaseKey && !apiUrl && !domain) return undefined;
  return { supabaseUrl: supabaseUrl ?? null, supabaseKey: supabaseKey ?? null, apiUrl: apiUrl ?? null, linkDomain: domain ?? null };
}

/**
 * DC-041 iOS privacy manifest (written to PrivacyInfo.xcprivacy by prebuild).
 *
 * Required-reason APIs: the union of the reasons declared by the native SDKs this app links
 * (React Native, expo-constants, expo-file-system, expo-system-ui, react-native-worklets), so the
 * declarations survive static linking. Collected data: only what this build sends. It signs in
 * with email and password (Supabase Auth) and calls the Plan Pal API with the account's user ID;
 * the password is a credential, not a collected data type. No tracking, no tracking domains, no
 * analytics, advertising or crash SDK. Native voice, tasks and AI features are not in this build:
 * when they ship, add their data types here and in docs/architecture/sdk-privacy-inventory.md.
 */
export const IOS_PRIVACY_MANIFEST = {
  NSPrivacyTracking: false,
  NSPrivacyTrackingDomains: [] as string[],
  NSPrivacyAccessedAPITypes: [
    { NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryUserDefaults', NSPrivacyAccessedAPITypeReasons: ['CA92.1'] },
    { NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryFileTimestamp', NSPrivacyAccessedAPITypeReasons: ['C617.1', '0A2A.1', '3B52.1'] },
    { NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryDiskSpace', NSPrivacyAccessedAPITypeReasons: ['E174.1', '85F4.1'] },
    { NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategorySystemBootTime', NSPrivacyAccessedAPITypeReasons: ['35F9.1'] },
  ],
  NSPrivacyCollectedDataTypes: [
    {
      NSPrivacyCollectedDataType: 'NSPrivacyCollectedDataTypeEmailAddress',
      NSPrivacyCollectedDataTypeLinked: true,
      NSPrivacyCollectedDataTypeTracking: false,
      NSPrivacyCollectedDataTypePurposes: ['NSPrivacyCollectedDataTypePurposeAppFunctionality'],
    },
    {
      NSPrivacyCollectedDataType: 'NSPrivacyCollectedDataTypeUserID',
      NSPrivacyCollectedDataTypeLinked: true,
      NSPrivacyCollectedDataTypeTracking: false,
      NSPrivacyCollectedDataTypePurposes: ['NSPrivacyCollectedDataTypePurposeAppFunctionality'],
    },
  ],
};

/**
 * DC-041 Android permission audit. The prebuild template and expo-file-system add these, but no
 * screen uses an overlay, vibration or shared storage, so they are removed from the merged manifest.
 * INTERNET stays (API and sign-in). RECORD_AUDIO is not requested: the microphone is a separate,
 * runtime permission that arrives only with native voice capture.
 */
export const ANDROID_BLOCKED_PERMISSIONS = [
  'android.permission.SYSTEM_ALERT_WINDOW',
  'android.permission.VIBRATE',
  'android.permission.READ_EXTERNAL_STORAGE',
  'android.permission.WRITE_EXTERNAL_STORAGE',
];

/**
 * DC-042 release guard. Preview and production builds are signed with the owner's credentials and
 * must carry the owner's store identifiers, never the development defaults above. The values come
 * from the EAS environment for the profile (see docs/runbooks/mobile-release-builds.md). The commit
 * that EAS built is embedded so a binary can be traced back to source.
 */
export const RELEASE_VARIANTS = ['preview', 'production'] as const;
export type ReleaseVariant = (typeof RELEASE_VARIANTS)[number];
const IOS_BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const ANDROID_PACKAGE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;

export function releaseSettings(): { variant: ReleaseVariant; commit: string | null } | undefined {
  const variant = optionalEnv('APP_VARIANT');
  if (!variant || variant === 'development') return undefined;
  if (!(RELEASE_VARIANTS as readonly string[]).includes(variant)) {
    throw new Error(`APP_VARIANT must be development, preview or production, not "${variant}".`);
  }
  const required = ['PLAN_PAL_IOS_BUNDLE_ID', 'PLAN_PAL_ANDROID_PACKAGE', 'PLAN_PAL_EAS_PROJECT_ID'];
  const missing = required.filter((name) => !optionalEnv(name));
  if (missing.length) {
    throw new Error(`A ${variant} build needs the owner's ${missing.join(', ')}. Set them in the EAS environment for this profile.`);
  }
  const ios = optionalEnv('PLAN_PAL_IOS_BUNDLE_ID') as string;
  const android = optionalEnv('PLAN_PAL_ANDROID_PACKAGE') as string;
  if (ios === DEV_IOS_BUNDLE_ID || android === DEV_ANDROID_PACKAGE) {
    throw new Error(`A ${variant} build cannot use the development identifier ${DEV_IOS_BUNDLE_ID}.`);
  }
  if (!IOS_BUNDLE_ID.test(ios)) throw new Error('PLAN_PAL_IOS_BUNDLE_ID must be a reverse-DNS bundle ID, such as com.example.planpal.');
  if (!ANDROID_PACKAGE.test(android)) throw new Error('PLAN_PAL_ANDROID_PACKAGE must be a Java package name, such as com.example.planpal.');
  const commit = optionalEnv('EAS_BUILD_GIT_COMMIT_HASH') ?? optionalEnv('PLAN_PAL_GIT_COMMIT') ?? null;
  if (commit && !/^[0-9a-f]{40}$/.test(commit)) throw new Error('The build commit must be a full 40-character git hash.');
  return { variant: variant as ReleaseVariant, commit };
}

/** Google's published sample AdMob app ids (not an account of ours). Used unless the owner sets real ones. */
export const GOOGLE_SAMPLE_ADMOB_APP_IDS = Object.freeze({ android: 'ca-app-pub-3940256099942544~3347511713', ios: 'ca-app-pub-3940256099942544~1458002511' });

/**
 * DC-062: the AdMob app ids the SDK needs at start-up. Google's sample ids unless PLAN_PAL_ADS_ANDROID_APP_ID and PLAN_PAL_ADS_IOS_APP_ID
 * are set; ads mode `production` refuses the sample ids. The SDK (react-native-google-mobile-ads) is NOT installed until the owner
 * approves it (DC-064 `adSdks`); the ids are still validated so the settings are right when it is. See docs/runbooks/advertising.md.
 */
export function adMobAppIds() {
  const android = optionalEnv('PLAN_PAL_ADS_ANDROID_APP_ID') ?? GOOGLE_SAMPLE_ADMOB_APP_IDS.android;
  const ios = optionalEnv('PLAN_PAL_ADS_IOS_APP_ID') ?? GOOGLE_SAMPLE_ADMOB_APP_IDS.ios;
  const appId = /^ca-app-pub-\d{16}~\d{10}$/;
  if (!appId.test(android) || !appId.test(ios)) throw new Error('PLAN_PAL_ADS_ANDROID_APP_ID and PLAN_PAL_ADS_IOS_APP_ID must be AdMob app ids (ca-app-pub-…~…).');
  if (optionalEnv('PLAN_PAL_ADS_MODE') === 'production' && (android === GOOGLE_SAMPLE_ADMOB_APP_IDS.android || ios === GOOGLE_SAMPLE_ADMOB_APP_IDS.ios)) {
    throw new Error('PLAN_PAL_ADS_MODE=production needs real PLAN_PAL_ADS_ANDROID_APP_ID and PLAN_PAL_ADS_IOS_APP_ID (Google sample app ids are refused).');
  }
  return { android, ios };
}

/**
 * DC-062: advertising build settings, written to `extra.ads` only when set. Mode `off` (the default) requests no ads. Mode `test` uses
 * Google's sample ad units only and is refused for the production build profile. Mode `production` needs both real banner unit ids.
 * See docs/runbooks/advertising.md for the owner's activation steps.
 */
function adsSettings() {
  const mode = optionalEnv('PLAN_PAL_ADS_MODE');
  if (!mode || mode === 'off') return null;
  if (mode !== 'test' && mode !== 'production') throw new Error('PLAN_PAL_ADS_MODE must be off, test or production.');
  if (mode === 'test' && process.env.EAS_BUILD_PROFILE === 'production') throw new Error('PLAN_PAL_ADS_MODE=test is not allowed for the production build profile.');
  const audience = optionalEnv('PLAN_PAL_ADS_AUDIENCE') ?? 'unknown';
  const android = optionalEnv('PLAN_PAL_ADS_ANDROID_BANNER_UNIT');
  const ios = optionalEnv('PLAN_PAL_ADS_IOS_BANNER_UNIT');
  if (mode === 'production') {
    const real = (value: string | undefined) => Boolean(value && /^ca-app-pub-\d{16}\/\d{10}$/.test(value) && !value.startsWith('ca-app-pub-3940256099942544/'));
    if (!real(android) || !real(ios)) throw new Error('PLAN_PAL_ADS_MODE=production needs real PLAN_PAL_ADS_ANDROID_BANNER_UNIT and PLAN_PAL_ADS_IOS_BANNER_UNIT (Google test ids are refused).');
  }
  return { mode, audience, ...(android ? { androidBannerUnitId: android } : {}), ...(ios ? { iosBannerUnitId: ios } : {}) };
}

export default ({ config }: ConfigContext): ExpoConfig => {
  const release = releaseSettings();
  const easProjectId = optionalEnv('PLAN_PAL_EAS_PROJECT_ID');
  const adsExtra = adsSettings();
  adMobAppIds(); // validated even while the SDK is not installed (see above)
  const domain = linkDomain();
  const identity = identityExtra(domain);
  return {
    ...config,
    name: 'Plan Pal',
    slug: 'plan-pal',
    version: '0.1.0',
    scheme: 'planpal',
    platforms: ['ios', 'android'],
    orientation: 'portrait',
    userInterfaceStyle: 'automatic',
    backgroundColor: '#F4F5F7',
    runtimeVersion: { policy: 'fingerprint' },
    ios: {
      bundleIdentifier: optionalEnv('PLAN_PAL_IOS_BUNDLE_ID') ?? DEV_IOS_BUNDLE_ID,
      buildNumber: '1',
      supportsTablet: true,
      // Universal links need the owner's apple-app-site-association on this domain.
      ...(domain ? { associatedDomains: [`applinks:${domain}`] } : {}),
      privacyManifests: IOS_PRIVACY_MANIFEST,
    },
    android: {
      package: optionalEnv('PLAN_PAL_ANDROID_PACKAGE') ?? DEV_ANDROID_PACKAGE,
      versionCode: 1,
      softwareKeyboardLayoutMode: 'resize',
      predictiveBackGestureEnabled: false,
      blockedPermissions: ANDROID_BLOCKED_PERMISSIONS,
      // Verified App Links need the owner's assetlinks.json on this domain.
      ...(domain
        ? {
            intentFilters: [
              {
                action: 'VIEW',
                autoVerify: true,
                // Same paths as LINK_PATHS in src/features/identity/config.ts.
                data: [
                  { scheme: 'https', host: domain, path: '/auth/recovery' },
                  { scheme: 'https', host: domain, path: '/sign-in' },
                ],
                category: ['BROWSABLE', 'DEFAULT'],
              },
            ],
          }
        : {}),
    },
    plugins: [
      'expo-router',
      // Keychain/Keystore items are excluded from Android auto backup.
      ['expo-secure-store', { configureAndroidBackup: true }],
      [
        'expo-audio',
        {
          microphonePermission: 'Plan Pal uses the microphone only while you record a voice command.',
          recordAudioAndroid: true,
          // Recording and playback stop when the app leaves the screen (DC-038).
          enableBackgroundRecording: false,
          enableBackgroundPlayback: false,
        },
      ],
    ],
    experiments: { typedRoutes: false },
    extra: {
      ...(easProjectId ? { eas: { projectId: easProjectId } } : {}),
      ...(identity ? { identity } : {}),
      ...(optionalEnv('PLAN_PAL_STORE_PRODUCTS') ? { store: { products: optionalEnv('PLAN_PAL_STORE_PRODUCTS'), proPlusLimits: optionalEnv('PLAN_PAL_PRO_PLUS_LIMITS') ?? null } } : {}),
      compat: { storeUrlIos: storeUrl('PLAN_PAL_STORE_URL_IOS'), storeUrlAndroid: storeUrl('PLAN_PAL_STORE_URL_ANDROID') },
      ...(adsExtra ? { ads: adsExtra } : {}),
      ...(release ? { release } : {}),
    },
  };
};
