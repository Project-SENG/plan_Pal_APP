# Advertising runbook (DC-062)

Plan Pal's free plan may show **one labelled, non-rewarded banner**. Paid plans (any tier with the `ad_free` capability) never request an ad. This runbook is for the owner who switches ads on. Nothing here is switched on in the shipped build.

## What exists, and what does not

| Built and tested | Not done (owner or later work) |
|---|---|
| One decision function used by web and native (`apps/web/src/features/ads/core.ts`) | The AdMob SDK is **not installed** (`react-native-google-mobile-ads` is not a dependency), so no native ad can load |
| Free/paid gate, consent, audience, offline, placement and no-content checks, fail-closed | The **Templates gallery does not exist** in web or mobile, so `AdSlot` is mounted on **no screen**. No ad appears anywhere today |
| Request guard: no automatic refresh, 60 s minimum gap, 6 per hour, closed slot can never request again | No real ad unit, AdMob app id or `app-ads.txt` |
| Native adapter code behind an SDK interface with no rewarded or interstitial member | No store sandbox or device test with real or test ads |
| Web first-party sponsored adapter (no network, no script, no cookie) with one test creative | No production sponsor; **web ad-network eligibility not verified** (see below) |
| Consent card (PRV-01) and Settings controls (PRV-02, PRV-04), local storage, default off | Store privacy forms and the privacy policy (owner) |
| Tests and request-count evidence (`docs/evidence/dc062/network-trace.json`) | Invalid-traffic monitoring is an AdMob console task, not code |

## Placement inventory

| Id | Surface | Status |
|---|---|---|
| ADS-01 | Bottom of the Templates gallery, one fixed-height (96 px) slot, last child | **Component ready, not mounted** (gallery missing) |
| none | Today, Tasks, Matrix, Schedule, task editor, voice, plan preview, command, billing, subscription, onboarding | **Never**. `decideAds` returns `placement_not_allowed`; a test scans the source so `AdSlot` cannot be mounted on a file that is not a templates screen |

When the gallery is built, render `<AdSlot placement="templates_gallery_end" contentCount={cards.length} />` once, as the last child. It renders nothing (no container, no gap) when it must not show.

## Rules the code enforces

1. A session is **free** only when the entitlement loaded and has no `ad_free`. Loading, signed out and a failed read count as not free: zero requests.
2. Paid: no SDK start, no banner, no consent card, no container. Upgrading while an ad shows removes it at once.
3. The audience must be declared `general`. `unknown` and `child_directed` mean no ads. The default is `unknown`.
4. The person must have chosen "Accept ads" (equal-weight Accept and Reject). Reject, or never answered, means no ads. Personalisation is a separate switch, off by default; requests are non-personalised unless it is on.
5. Offline and "provider off" (the default mode) mean no request.
6. No reward, credit, referral or entitlement code is imported by the ad code, and the SDK type has no rewarded, interstitial or app-open member. A tap on an ad cannot change anything in the account.
7. Task, list, note, voice and command content never reaches an ad request. The ad code does not import those features (scanned by a test); targeting keywords are not set.
8. No-fill and errors collapse silently (ADS-04): no error text, no ad-blocker message, no retry.

## Owner activation, native (AdMob)

Do these in order. Stop at any step you cannot answer.

1. **Decide the audience.** If Plan Pal is, or may be, directed to children or mixed-audience, do not enable ads. Set `PLAN_PAL_ADS_AUDIENCE=general` only when you have decided the app is for a general audience and answered Google Play's Families and Apple's age-rating questions to match. This is a legal and policy decision for the owner, not a code default.
2. **Create the AdMob app and two banner units** (Android, iOS). Keep the ids out of git; they are build-time environment values.
3. **Install the SDK at a pinned version** in `apps/mobile`: `npm install --save-exact react-native-google-mobile-ads@17.6.1`. Check its peer range against the app's React Native version first (17.6.1 expects React Native 0.86 or newer; if the app is older, pick a matching release). Commit the lockfile.
4. **Add the Expo plugin** in `app.config.ts` with the AdMob app ids (`androidAppId`, `iosAppId`), from environment values. Use Google's sample app ids for development builds.
5. **Update the privacy declarations and the tests that pin them**, in the same pull request: `apps/mobile/src/__tests__/privacy-manifest.test.ts`, `tests/foundation` dependency pins, `docs/architecture/sdk-privacy-inventory.md`, and the store forms (see [advertising-privacy.md](../architecture/advertising-privacy.md)). Re-read the SDK's own privacy manifest and Google's data-disclosure page at the pinned version; do not rely on the list in this repo.
6. **Test mode first.** Build with `PLAN_PAL_ADS_MODE=test`. Only Google's sample banner id is ever used in test mode. `EAS_BUILD_PROFILE=production` refuses test mode. Verify on a device: free account shows the labelled test banner; a paid account shows nothing and a network capture shows no request to Google ad hosts.
7. **Production mode.** Set `PLAN_PAL_ADS_MODE=production` with both real unit ids. Config refuses Google test ids in production. Never tap a production ad yourself; use test devices in AdMob.
8. **`app-ads.txt`** on the developer website listed in both stores.
9. **Invalid-traffic monitoring.** In AdMob, turn on the invalid-traffic and policy-center notifications to a monitored address, and check them weekly after launch. The code already prevents bursts (no refresh, gap and hourly cap); a sudden rise in requests per user is the signal to investigate.

Rollback: set `PLAN_PAL_ADS_MODE=off` (or leave it unset) and rebuild. No ad is requested. There is also no server flag yet; a remote switch would be a later ticket.

## Web inventory eligibility (documented, not verified)

The web adapter serves **first-party sponsored placements** bundled with the app: text and an https link, no third-party script, no cookie, no network request. The production list ships empty, so production web shows nothing until the owner adds a signed sponsor agreement and creatives to `apps/web/src/features/ads/sponsors.ts` (each creative is validated: length limits, https only, no click or reward copy, no user or task data in the link).

Web ad networks such as AdSense were **not** integrated. Whether a signed-in task application with little public content qualifies for their inventory was **not verified** and is not claimed. Do not add a network script without that approval, and add its hosts to the privacy policy and the request-count tests first.

## Evidence

`docs/evidence/dc062/network-trace.json` counts ad requests per scenario (paid, free, loading, declined, unset, offline, off, no fill, error, upgrade). It comes from the same counter the slot uses; it is **not** a capture of real device traffic, because no SDK is installed. When the SDK is installed, repeat the capture in step 6 with a proxy and attach it.
