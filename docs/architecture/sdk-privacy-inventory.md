# DC-041 SDK inventory, privacy manifest and store declarations

This document maps the SDKs this build includes and the data it actually sends to the iOS privacy manifest, the Android permission list and the store privacy forms. Read it with [ai-consent.md](ai-consent.md). Engineering prepares the declarations. **Only the owner submits the App Store Connect and Play Console forms.** Nothing here claims that a form was submitted.

Sources checked on 2026-12-16 against the installed dependency tree (`apps/mobile/package-lock.json`):

- `node node_modules/expo-modules-autolinking/bin/expo-modules-autolinking.js resolve --platform ios --json` and `... react-native-config --platform ios --json` list the native modules that are linked.
- Every `PrivacyInfo.xcprivacy` under those packages was read.
- `npx expo config --type introspect` shows the generated Android manifest.
- The source code was read for every network call.

`apps/mobile/src/__tests__/privacy-manifest.test.ts` re-checks the dependency list, the required-reason APIs, the declared data and the permissions on every `npm run test:mobile`.

## 1. What the native app sends today

| Destination | Code | Data | When |
|---|---|---|---|
| Supabase Auth (`PLAN_PAL_SUPABASE_URL`, owner's project) | `@supabase/supabase-js` in `src/features/identity/` | Email address and password (sign-in, sign-up, recovery); session tokens; the `X-Client-Info` library version header | User action |
| Plan Pal API (`PLAN_PAL_API_URL`, HTTPS only except loopback) | `AccountSession.request` | Bearer token, so the API knows the user ID; `GET /identity/session`; `GET/PATCH /consents` (the AI-sharing choice) | Sign-in, resume, Settings |
| Device storage | `expo-secure-store` | The Supabase session in the iOS Keychain or Android Keystore. It is excluded from Android backup (`configureAndroidBackup`) and cleared on sign-out. | Sign-in |

Nothing else is sent. The app has no analytics, advertising (DC-062 prepared an optional AdMob adapter, but the SDK is not installed; see [advertising-privacy.md](advertising-privacy.md)), crash-reporting, attribution or tracking SDK, no OTA updates (`expo-updates` is not included) and no AI feature. In debug builds only, `expo-dev-client` connects to the developer's Metro server; release builds do not include the launcher. The microphone is used only by the DC-038 microphone test (`expo-audio`): the recording stays on the device, is not uploaded and stops when the app leaves the screen. The camera, location, contacts, photos and notifications are not used.

The **web app** (`apps/web`) uses `@supabase/supabase-js` for sign-in and calls the same API. It also uploads voice recordings and command text, which reach OpenAI only through the API and only with consent (see [ai-consent.md](ai-consent.md)). Store forms do not cover the web app. Its privacy policy is an owner item.

## 2. SDK inventory (native, direct dependencies)

| Package | Version | Native code | Network | Data / storage | Privacy manifest |
|---|---|---|---|---|---|
| `@supabase/supabase-js` | 2.119.0 | No | Supabase Auth | Email, password, tokens | n/a (JavaScript) |
| `expo-audio` | 58.0.12 | Yes | No | Microphone input while a recording is on screen; the file stays on the device and is not uploaded; background recording and playback are off (`enableBackgroundRecording`/`enableBackgroundPlayback` false) | None shipped |
| `expo-secure-store` | 58.0.4 | Yes | No | Session in Keychain/Keystore | None shipped: Keychain is not a required-reason API |
| `expo` (brings `expo-asset`, `expo-file-system`, `expo-keep-awake`, `expo-modules-core`, `expo-modules-jsi`, `@expo/dom-webview`) | 58.1.3 | Yes | No (app use) | App files only | `expo-file-system`: FileTimestamp `0A2A.1`, `3B52.1`; DiskSpace `E174.1`, `85F4.1` |
| `expo-constants` | 58.0.16 | Yes | No | Build config | UserDefaults `CA92.1` |
| `expo-system-ui` | 58.0.7 | Yes | No | Appearance | UserDefaults `CA92.1` |
| `expo-router` (brings `react-native-reanimated`, `react-native-worklets`, `react-native-gesture-handler`, `expo-glass-effect`) | 58.1.0 | Yes | No | Navigation state | `react-native-worklets`: SystemBootTime `35F9.1` |
| `expo-dev-client` (brings `expo-dev-launcher`, `expo-dev-menu`, `expo-manifests`, `expo-json-utils`, `expo-updates-interface`) | 58.0.23 | Yes (debug) | Metro, debug only | None | None shipped |
| `expo-font`, `expo-linking`, `expo-status-bar`, `@expo/vector-icons`, `@expo/metro-runtime` (brings `@expo/log-box`) | see `package.json` | Some | No | None | None shipped |
| `react-native` | 0.88.2 | Yes | No (app use) | None | FileTimestamp `C617.1`; UserDefaults `CA92.1`; SystemBootTime `35F9.1` (React, cxxreact, timing, Folly, boost, glog) |
| `react-native-safe-area-context`, `react-native-screens`, `react-native-url-polyfill`, `react`, `react-dom` | see `package.json` | Some | No | None | None shipped |

## 3. iOS privacy manifest

`apps/mobile/app.config.ts` exports `IOS_PRIVACY_MANIFEST` as `ios.privacyManifests`, and Expo prebuild writes it to `PrivacyInfo.xcprivacy`.

| Field | Value | Why |
|---|---|---|
| `NSPrivacyTracking` | `false` | No tracking, no data broker, no advertising SDK |
| `NSPrivacyTrackingDomains` | `[]` | No tracking domains |
| `NSPrivacyAccessedAPICategoryUserDefaults` | `CA92.1` | expo-constants, expo-system-ui, React Native |
| `NSPrivacyAccessedAPICategoryFileTimestamp` | `C617.1`, `0A2A.1`, `3B52.1` | React Native (and its Folly/boost/glog), expo-file-system |
| `NSPrivacyAccessedAPICategoryDiskSpace` | `E174.1`, `85F4.1` | expo-file-system |
| `NSPrivacyAccessedAPICategorySystemBootTime` | `35F9.1` | React Native timing, boost, react-native-worklets |
| `NSPrivacyCollectedDataTypeEmailAddress` | linked, not tracking, App Functionality | Supabase sign-in |
| `NSPrivacyCollectedDataTypeUserID` | linked, not tracking, App Functionality | API calls are tied to the account |

The SDKs ship their own manifests. The app-level copy repeats their reasons so the declarations survive static linking. When a dependency changes, the privacy test fails until this table and `app.config.ts` are updated.

## 4. Android permission audit

| Permission | Source | Needed | Result |
|---|---|---|---|
| `INTERNET` | Prebuild template | Yes: API and sign-in | Kept |
| `SYSTEM_ALERT_WINDOW` | Prebuild template | No: no overlay | `blockedPermissions` (`tools:node="remove"`) |
| `VIBRATE` | Prebuild template | No: no haptics | Removed |
| `READ_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE` | Template and the `expo-file-system` library manifest | No: no shared storage | Removed (also from the library manifest when manifests merge) |
| `RECORD_AUDIO` | Not declared | Not in this build | Absent. Native voice will ask for it at run time, separately from AI consent. |

Introspection after the change lists `INTERNET` as the only permission that stays. The four others carry `tools:node="remove"`.

## 5. Store declarations to submit (owner)

These answers describe **this build**. The forms must describe the build that is submitted. Update this section, `IOS_PRIVACY_MANIFEST` and the privacy test together when native tasks, voice or AI ship.

**App Store Connect, App Privacy:**

- Data collected: **Contact Info, Email Address**, and **Identifiers, User ID**. For both: linked to the user, not used for tracking, purpose App Functionality.
- Everything else: not collected.
- Tracking: No.

**Google Play Console, Data safety:**

- Collected: **Personal info, Email address** and **Personal info, User IDs**. For both: required, purpose Account management and App functionality, not shared. Supabase acts as a service provider, which Play does not count as sharing.
- Data is encrypted in transit: yes (HTTPS; the app refuses a non-HTTPS API except loopback).
- Users can ask for deletion: depends on DC-040 (account deletion). Answer only after it ships.
- No data is shared with third parties for advertising or analytics.

**When native features ship (not now):**

- Tasks and notes add *User Content, Other User Content* (Apple) and *App activity / Other user-generated content* (Play).
- Native voice adds *Audio Data* (Apple) and *Audio, Voice or sound recordings* (Play), plus `RECORD_AUDIO` and `NSMicrophoneUsageDescription`.
- AI features add the OpenAI transfer (consent-gated) to the privacy policy.

## 6. Owner-blocked items

1. Fill in **App Store Connect, App Privacy** with Section 5 for the submitted build.
2. Fill in **Play Console, Data safety** with Section 5, including the account-deletion URL once DC-040 provides it.
3. Publish a **privacy policy URL** that names Supabase (authentication) and OpenAI (consent-gated AI processing, abuse-monitoring retention up to 30 days), and enter it in both consoles.
4. Confirm the provider terms and data-processing agreements with Supabase and OpenAI for the chosen regions.
5. On macOS or EAS, run an iOS prebuild/build and confirm that the generated `PrivacyInfo.xcprivacy` matches Section 3. Windows cannot generate the iOS project. Check Xcode's privacy report for the archive.
6. On an APK/AAB build (DC-035 CI or local Gradle), confirm with `aapt dump permissions` that the merged manifest contains only `INTERNET`. Check on a device that the debug dev menu still opens without `SYSTEM_ALERT_WINDOW`.
