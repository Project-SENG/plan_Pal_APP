# Advertising privacy declarations (DC-062)

**Current build: the Google Mobile Ads SDK is not installed** (removed until the owner approves it in DC-064 `adSdks`), so no native ad can load and the app's privacy manifest and SDK inventory are unchanged. Once approved it is added at 17.6.1 and brings its own manifest in its CocoaPod; the sections below describe what applies then. This page prepares the store answers the owner needs before ads are switched on. It is not a submitted form.

## The AdMob SDK, once approved and installed

Google's iOS data-disclosure page for the Google Mobile Ads SDK lists these data types (read at 17.6.x; **re-read at the version you pin**): crash logs, performance data, device identifier, advertising data, coarse location (from IP address), and other product interactions. Google's page does not settle whether you must declare tracking or show the App Tracking Transparency prompt; that depends on whether personalised ads are used. Decide it with the owner and the store's current rules.

| Item | Not personalised (default in Plan Pal) | Personalised (person opted in) |
|---|---|---|
| Apple privacy "nutrition label" | Declare the SDK's data types, used for third-party advertising | Same, plus linked to the device and used for tracking if Apple's definition applies |
| `NSPrivacyTracking` and ATT prompt | Owner to confirm with Apple's current guidance | Likely required |
| Google Play Data safety | Declare data shared with Google for advertising | Same, plus "personalised" use |
| Google UMP consent form | Shown by `AdsConsent.gatherConsent()` where the law requires it (EEA, UK) | Same |
| Privacy policy | Name Google AdMob, the data it receives, and how to turn ads off | Same |

## What Plan Pal itself sends to ad providers

- **Never**: task titles or content, lists, notes, voice audio or text, typed commands, plan content, account email or id.
- Ad requests set no keywords and no content URL. The only app-controlled inputs are the unit id, the banner size, the non-personalised flag, the audience tags (not child-directed, not under the age of consent, maximum rating PG) and Google's own consent result.
- On the web, no data goes to any ad provider (first-party sponsored creatives only).

## What is stored on the device

Only the person's ad choice (`ads`: unset, allowed or declined; `personalized`: true or false), per account, in secure storage on native and local storage on web. It is not sent to the Plan Pal server. If it cannot be saved or read, the most private value applies (no ads). Deleting the account's local data or signing out of the device removes it.

## Owner decisions still open

1. Audience declaration (general or not) and the store questionnaires that depend on it.
2. Whether personalised ads are offered at all (the switch exists, default off).
3. ATT and tracking declarations, once the SDK version is pinned.
4. Privacy policy text and the public website's `app-ads.txt`.
5. Whether to allow web sponsors, and a signed sponsor agreement.
